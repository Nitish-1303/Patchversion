import { Pool } from 'pg';
import crypto from 'crypto';
import { createRequire } from 'module';
import { createTwoFilesPatch } from 'diff';
import { PostgresStore } from '../src/db/postgres-store';
import { loadMigrationFiles } from '../src/db/migration-runner';
import { QuotaExceededError, startOfUtcMonth } from '../src/billing/quota';
import {
  DeliveryReservationInvariantError,
  PatchPrConflictError,
} from '../src';

const { assertDisposableLocalDatabase } = createRequire(__filename)(
  '../../../scripts/hosted-db-guard.js',
) as { assertDisposableLocalDatabase: (value: string) => string };

/**
 * Multi-connection PostgreSQL concurrency tests for S3 claimDelivery.
 * Skips unless a disposable local DATABASE_URL / POSTGRES_URL is configured.
 * Does not use Neon or shared hosted databases.
 */
const connectionString = assertDisposableLocalDatabase(
  process.env.DATABASE_URL || process.env.POSTGRES_URL || '',
);

const describeLive = connectionString ? describe : describe.skip;

describeLive('claimDelivery PostgreSQL multi-worker concurrency', () => {
  let pool: Pool;
  let testSchema: string;
  let store: PostgresStore;

  const tenantId = 'ten_pg_claim';
  const userId = 'usr_pg_claim';
  const repoId = 'repo_pg_claim';
  const findingId = 'finding_pg_claim';
  const findingIdB = 'finding_pg_claim_b';
  let patchA = '';
  let patchB = '';
  let patchC = '';

  beforeAll(async () => {
    if (!connectionString) return;
    pool = new Pool({ connectionString, max: 8 });
    const schemaSuffix = crypto.randomBytes(4).toString('hex');
    testSchema = `patchbay_s3_claim_${schemaSuffix}`;
    pool.on('connect', (client) => {
      client.query(`SET search_path TO ${testSchema}, public;`);
    });
    const client = await pool.connect();
    try {
      await client.query(`CREATE SCHEMA ${testSchema};`);
      await client.query(`SET search_path TO ${testSchema}, public;`);
    } finally {
      client.release();
    }
    store = new PostgresStore({ pool, schema: testSchema });
    await store.runMigrations();
  });

  afterAll(async () => {
    if (!pool || !testSchema) return;
    const client = await pool.connect();
    try {
      await client.query(`DROP SCHEMA IF EXISTS ${testSchema} CASCADE;`);
    } finally {
      client.release();
      await pool.end();
    }
  });

  beforeEach(async () => {
    await store.createTenant('PG Claim', tenantId);
    await store.updateTenantPlan(tenantId, 'developer');
    await store.createUser(tenantId, 'pg@example.com', 'owner', 'pg-user', undefined, userId);
    const inst = await store.saveInstallation(tenantId, 42, 'acme');
    await store.saveRepository(tenantId, inst.id, {
      id: repoId,
      githubRepoId: 99,
      fullName: 'acme/app',
      owner: 'acme',
      name: 'app',
      defaultBranch: 'main',
      isPrivate: false,
      isDemo: true,
    });

    const seedFinding = async (id: string, pkg: string) => {
      const change = {
        id: `change_${id}`,
        packageName: pkg,
        ecosystem: 'npm' as const,
        fromVersion: '1.0.0',
        toVersion: '2.0.0',
        detectedAt: new Date().toISOString(),
        source: 'registry' as const,
        sourceUrl: 'https://example.com',
        rawNotes: 'break',
        classification: {
          isBreaking: true,
          confidence: 1,
          affectedExports: [],
          reason: 'break',
        },
        severity: 'breaking' as const,
      };
      await store.saveFinding(tenantId, repoId, {
        id,
        packageName: pkg,
        fromVersion: '1.0.0',
        toVersion: '2.0.0',
        isBreaking: true,
        changeRecord: change,
        impactAnalysis: {
          changeId: change.id,
          repoId,
          affectedCallSites: [],
          unaffectedCallSites: [],
          coveragePercent: 100,
          analyzedAt: new Date().toISOString(),
        },
        status: 'validated',
      });
    };

    await seedFinding(findingId, 'pkg-a');
    await seedFinding(findingIdB, 'pkg-b');
    const diffA = createTwoFilesPatch('a/index.js', 'b/index.js', 'old\n', 'a\n');
    const diffB = createTwoFilesPatch('a/index.js', 'b/index.js', 'old\n', 'b\n');
    const diffC = createTwoFilesPatch('a/index.js', 'b/index.js', 'old\n', 'c\n');
    patchA = (await store.savePatch(tenantId, findingId, diffA)).id;
    patchB = (await store.savePatch(tenantId, findingId, diffB)).id;
    patchC = (await store.savePatch(tenantId, findingIdB, diffC)).id;
  });

  afterEach(async () => {
    // Isolate suites by dropping tenant rows via schema recreate would be heavy;
    // use unique ids per run by wiping claim/reservation/PR tables for tenant.
    const client = await pool.connect();
    try {
      await client.query(`SET search_path TO ${testSchema}, public;`);
      await client.query('DELETE FROM delivery_operations WHERE tenant_id = $1', [tenantId]);
      await client.query('DELETE FROM pr_quota_reservations WHERE tenant_id = $1', [tenantId]);
      await client.query('DELETE FROM delivery_claims WHERE tenant_id = $1', [tenantId]);
      await client.query('DELETE FROM pull_requests WHERE tenant_id = $1', [tenantId]);
      await client.query('DELETE FROM approvals WHERE tenant_id = $1', [tenantId]);
      await client.query('DELETE FROM validations WHERE tenant_id = $1', [tenantId]);
      await client.query('DELETE FROM patches WHERE tenant_id = $1', [tenantId]);
      await client.query('DELETE FROM findings WHERE tenant_id = $1', [tenantId]);
      await client.query('DELETE FROM repositories WHERE tenant_id = $1', [tenantId]);
      await client.query('DELETE FROM installations WHERE tenant_id = $1', [tenantId]);
      await client.query('DELETE FROM users WHERE tenant_id = $1', [tenantId]);
      await client.query('DELETE FROM tenants WHERE id = $1', [tenantId]);
    } finally {
      client.release();
    }
  });

  test('two workers / two patches same finding: exactly one claim wins', async () => {
    const storeA = new PostgresStore({ pool, schema: testSchema });
    const storeB = new PostgresStore({ pool, schema: testSchema });
    const results = await Promise.all([
      storeA.claimDelivery(tenantId, patchA, 'worker-a'),
      storeB.claimDelivery(tenantId, patchB, 'worker-b'),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  test('developer quota: two findings compete for limit 1 across connections', async () => {
    const storeA = new PostgresStore({ pool, schema: testSchema });
    const storeB = new PostgresStore({ pool, schema: testSchema });
    const settled = await Promise.allSettled([
      storeA.claimDelivery(tenantId, patchA, 'worker-a'),
      storeB.claimDelivery(tenantId, patchC, 'worker-b'),
    ]);
    const fulfilled = settled.filter(r => r.status === 'fulfilled' && r.value === true);
    const rejectedQuota = settled.filter(
      r => r.status === 'rejected' && r.reason instanceof QuotaExceededError,
    );
    const refused = settled.filter(r => r.status === 'fulfilled' && r.value === false);
    expect(fulfilled.length).toBe(1);
    expect(rejectedQuota.length + refused.length).toBe(1);
  });

  test('expired active claim recovery across connections', async () => {
    expect(await store.claimDelivery(tenantId, patchA, 'worker-a', 120)).toBe(true);
    const client = await pool.connect();
    try {
      await client.query(`SET search_path TO ${testSchema}, public;`);
      await client.query(
        `UPDATE delivery_claims SET expires_at = NOW() - INTERVAL '1 minute'
         WHERE tenant_id = $1 AND patch_id = $2`,
        [tenantId, patchA],
      );
    } finally {
      client.release();
    }
    const storeB = new PostgresStore({ pool, schema: testSchema });
    expect(await storeB.claimDelivery(tenantId, patchB, 'worker-b')).toBe(true);
  });

  test('releaseDeliveryClaim releases reservation allowing another finding', async () => {
    expect(await store.claimDelivery(tenantId, patchA, 'worker-a')).toBe(true);
    await store.releaseDeliveryClaim(tenantId, patchA, 'released', 'worker-a');
    expect(await store.claimDelivery(tenantId, patchC, 'worker-b')).toBe(true);
  });

  test('same-patch claim returns false when PR already exists (no extra quota)', async () => {
    const patch = await store.getPatch(tenantId, patchA);
    if (!patch) throw new Error('missing patch');
    await store.saveValidation(tenantId, patchA, {
      status: 'passed',
      proof: {
        id: 'proof_pg',
        changeId: 'change_finding_pg_claim',
        repoId,
        baselineResult: { passed: 1, failed: 0, total: 1, output: 'ok', exitCode: 0 },
        redResult: { passed: 0, failed: 1, total: 1, output: 'fail', exitCode: 1 },
        greenResult: { passed: 1, failed: 0, total: 1, output: 'ok', exitCode: 0 },
        fixDiff: patch.diffContent,
        fixedFiles: ['index.js'],
        coverageVerified: 1,
        coverageTotal: 1,
        unverifiable: [],
        producedAt: new Date().toISOString(),
        sandboxType: 'local-process',
        durationMs: 1,
      },
      executionLogs: 'ok',
      durationMs: 1,
    });
    const approval = await store.approvePatch(tenantId, patchA, userId, patch.diffHash);
    await store.savePullRequest(tenantId, {
      repositoryId: repoId,
      findingId,
      patchId: patchA,
      approvalId: approval.id,
      githubPrNumber: 7,
      githubPrUrl: 'https://example.com/pr/7',
      branchName: 'patchversion/pkg-a-2.0.0',
      commitSha: 'sha7',
      isDraft: true,
      isSimulation: true,
    });
    expect(await store.claimDelivery(tenantId, patchA, 'worker-a')).toBe(false);
    expect(await store.claimDelivery(tenantId, patchC, 'worker-b')).toBe(true);
  });
});

describeLive('savePullRequest Batch 1 reservation integrity, savepoints & legacy schemas (PostgreSQL)', () => {
  let pool: Pool;
  let testSchema: string;
  let store: PostgresStore;

  const tenantId = 'ten_pg_b1';
  const otherTenantId = 'ten_pg_b1_other';
  const userId = 'usr_pg_b1';
  const repoId = 'repo_pg_b1';
  const findingId = 'finding_pg_b1';
  const findingIdB = 'finding_pg_b1_b';
  let patchA = '';
  let patchB = '';
  let patchC = '';

  function utcMonthOffsetIso(monthsDelta: number): string {
    const base = startOfUtcMonth();
    return new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth() + monthsDelta, 1, 0, 0, 0, 0)).toISOString();
  }

  async function withSchemaClient<T>(fn: (client: import('pg').PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query(`SET search_path TO ${testSchema}, public;`);
      return await fn(client);
    } finally {
      client.release();
    }
  }

  async function seedFindingOnStore(
    targetStore: PostgresStore,
    tId: string,
    rId: string,
    id: string,
    pkg: string,
  ) {
    const change = {
      id: `change_${id}`,
      packageName: pkg,
      ecosystem: 'npm' as const,
      fromVersion: '1.0.0',
      toVersion: '2.0.0',
      detectedAt: new Date().toISOString(),
      source: 'registry' as const,
      sourceUrl: 'https://example.com',
      rawNotes: 'break',
      classification: {
        isBreaking: true,
        confidence: 1,
        affectedExports: [],
        reason: 'break',
      },
      severity: 'breaking' as const,
    };
    await targetStore.saveFinding(tId, rId, {
      id,
      packageName: pkg,
      fromVersion: '1.0.0',
      toVersion: '2.0.0',
      isBreaking: true,
      changeRecord: change,
      impactAnalysis: {
        changeId: change.id,
        repoId: rId,
        affectedCallSites: [],
        unaffectedCallSites: [],
        coveragePercent: 100,
        analyzedAt: new Date().toISOString(),
      },
      status: 'validated',
    });
  }

  async function prepareApprovedPatchOnStore(
    targetStore: PostgresStore,
    tId: string,
    rId: string,
    uId: string,
    pId: string,
  ) {
    const patch = await targetStore.getPatch(tId, pId);
    if (!patch) throw new Error(`missing patch ${pId}`);
    await targetStore.saveValidation(tId, pId, {
      status: 'passed',
      proof: {
        id: `proof_${pId}`,
        changeId: `change_${patch.findingId}`,
        repoId: rId,
        baselineResult: { passed: 1, failed: 0, total: 1, output: 'ok', exitCode: 0 },
        redResult: { passed: 0, failed: 1, total: 1, output: 'fail', exitCode: 1 },
        greenResult: { passed: 1, failed: 0, total: 1, output: 'ok', exitCode: 0 },
        fixDiff: patch.diffContent,
        fixedFiles: ['index.js'],
        coverageVerified: 1,
        coverageTotal: 1,
        unverifiable: [],
        producedAt: new Date().toISOString(),
        sandboxType: 'local-process',
        durationMs: 1,
      },
      executionLogs: 'ok',
      durationMs: 1,
    });
    return targetStore.approvePatch(tId, pId, uId, patch.diffHash);
  }

  async function insertReservationRow(input: {
    id: string;
    tenantId: string;
    patchId: string;
    periodStart: string;
    status?: 'reserved' | 'committed' | 'released';
    committedAt?: string | null;
  }) {
    await withSchemaClient(async (client) => {
      await client.query(
        `INSERT INTO pr_quota_reservations
           (id, tenant_id, patch_id, period_start, status, worker_id, created_at, expires_at, committed_at)
         VALUES ($1, $2, $3, $4::timestamptz, $5, 'w-seed', NOW(), NOW() + INTERVAL '5 minutes', $6::timestamptz)`,
        [
          input.id,
          input.tenantId,
          input.patchId,
          input.periodStart,
          input.status ?? 'reserved',
          input.committedAt ?? null,
        ],
      );
    });
  }

  async function readReservationRow(id: string) {
    return withSchemaClient(async (client) => {
      const res = await client.query<{
        id: string;
        tenant_id: string;
        patch_id: string;
        status: string;
        committed_at: Date | string | null;
      }>(
        'SELECT id, tenant_id, patch_id, status, committed_at FROM pr_quota_reservations WHERE id = $1',
        [id],
      );
      return res.rows[0] ?? null;
    });
  }

  beforeAll(async () => {
    if (!connectionString) return;
    const schemaSuffix = crypto.randomBytes(4).toString('hex');
    testSchema = `patchbay_s5_b1_${schemaSuffix}`;
    const setupPool = new Pool({ connectionString, max: 2 });
    const setupClient = await setupPool.connect();
    try {
      await setupClient.query('CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public;');
      await setupClient.query('ALTER EXTENSION pgcrypto SET SCHEMA public;').catch(() => {});
      await setupClient.query(`CREATE SCHEMA ${testSchema};`);
    } finally {
      setupClient.release();
      await setupPool.end();
    }

    pool = new Pool({
      connectionString,
      max: 8,
      options: `-c search_path=${testSchema},public`,
    });
    store = new PostgresStore({ pool, schema: testSchema });
    await store.runMigrations();
  });

  afterAll(async () => {
    if (!pool || !testSchema) return;
    const client = await pool.connect();
    try {
      await client.query(`DROP SCHEMA IF EXISTS ${testSchema} CASCADE;`);
    } finally {
      client.release();
      await pool.end();
    }
  });

  beforeEach(async () => {
    await store.createTenant('PG B1', tenantId);
    await store.updateTenantPlan(tenantId, 'developer');
    await store.createUser(tenantId, 'b1pg@example.com', 'owner', 'b1pg-user', undefined, userId);
    const inst = await store.saveInstallation(tenantId, 52, 'acme');
    await store.saveRepository(tenantId, inst.id, {
      id: repoId,
      githubRepoId: 199,
      fullName: 'acme/app',
      owner: 'acme',
      name: 'app',
      defaultBranch: 'main',
      isPrivate: false,
      isDemo: true,
    });

    await seedFindingOnStore(store, tenantId, repoId, findingId, 'pkg-a');
    await seedFindingOnStore(store, tenantId, repoId, findingIdB, 'pkg-b');
    patchA = (
      await store.savePatch(tenantId, findingId, createTwoFilesPatch('a/index.js', 'b/index.js', 'old\n', 'a\n'))
    ).id;
    patchB = (
      await store.savePatch(tenantId, findingId, createTwoFilesPatch('a/index.js', 'b/index.js', 'old\n', 'b\n'))
    ).id;
    patchC = (
      await store.savePatch(tenantId, findingIdB, createTwoFilesPatch('a/index.js', 'b/index.js', 'old\n', 'c\n'))
    ).id;
  });

  afterEach(async () => {
    await withSchemaClient(async (client) => {
      for (const tId of [tenantId, otherTenantId]) {
        await client.query('DELETE FROM delivery_operations WHERE tenant_id = $1', [tId]);
        await client.query('DELETE FROM pr_quota_reservations WHERE tenant_id = $1', [tId]);
        await client.query('DELETE FROM delivery_claims WHERE tenant_id = $1', [tId]);
        await client.query('DELETE FROM pull_requests WHERE tenant_id = $1', [tId]);
        await client.query('DELETE FROM approvals WHERE tenant_id = $1', [tId]);
        await client.query('DELETE FROM validations WHERE tenant_id = $1', [tId]);
        await client.query('DELETE FROM patches WHERE tenant_id = $1', [tId]);
        await client.query('DELETE FROM findings WHERE tenant_id = $1', [tId]);
        await client.query('DELETE FROM repositories WHERE tenant_id = $1', [tId]);
        await client.query('DELETE FROM installations WHERE tenant_id = $1', [tId]);
        await client.query('DELETE FROM users WHERE tenant_id = $1', [tId]);
        await client.query('DELETE FROM tenants WHERE id = $1', [tId]);
      }
    });
  });

  test('missing non-null reservation reference with valid fallback fails closed and rolls back complete transaction', async () => {
    const approval = await prepareApprovedPatchOnStore(store, tenantId, repoId, userId, patchA);
    const currentPeriod = utcMonthOffsetIso(0);

    await insertReservationRow({
      id: 'qres_pg_valid_fallback',
      tenantId,
      patchId: patchA,
      periodStart: currentPeriod,
      status: 'reserved',
    });

    await store.ensureDeliveryOperation({
      tenantId,
      patchId: patchA,
      branchName: 'patchversion/pkg-a-2.0.0',
    });

    await withSchemaClient(async (client) => {
      await client.query(
        'ALTER TABLE delivery_operations DROP CONSTRAINT IF EXISTS delivery_operations_reservation_id_fkey',
      );
      await client.query(
        'UPDATE delivery_operations SET reservation_id = $3 WHERE tenant_id = $1 AND patch_id = $2',
        [tenantId, patchA, 'qres_pg_missing_ref'],
      );
    });

    try {
      let caught: unknown;
      try {
        await store.savePullRequest(tenantId, {
          repositoryId: repoId,
          findingId,
          patchId: patchA,
          approvalId: approval.id,
          githubPrNumber: 601,
          githubPrUrl: 'https://example.com/pr/601',
          branchName: 'patchversion/pkg-a-2.0.0',
          commitSha: 'sha_pg_601',
          isDraft: true,
          isSimulation: false,
        });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(DeliveryReservationInvariantError);
      expect((caught as DeliveryReservationInvariantError).reason).toBe('missing_reservation');

      await withSchemaClient(async (client) => {
        const prCount = await client.query<{ count: string }>(
          'SELECT COUNT(*)::text AS count FROM pull_requests WHERE tenant_id = $1',
          [tenantId],
        );
        expect(prCount.rows[0].count).toBe('0');

        const fRes = await client.query<{ status: string }>(
          'SELECT status FROM findings WHERE tenant_id = $1 AND id = $2',
          [tenantId, findingId],
        );
        expect(fRes.rows[0].status).toBe('validated');

        const aRes = await client.query<{ status: string }>(
          'SELECT status FROM approvals WHERE tenant_id = $1 AND id = $2',
          [tenantId, approval.id],
        );
        expect(aRes.rows[0].status).toBe('active');
      });

      const fallback = await readReservationRow('qres_pg_valid_fallback');
      expect(fallback?.status).toBe('reserved');
      expect(fallback?.committed_at).toBeNull();
    } finally {
      await withSchemaClient(async (client) => {
        await client.query(
          'UPDATE delivery_operations SET reservation_id = NULL WHERE tenant_id = $1 AND patch_id = $2',
          [tenantId, patchA],
        );
        await client.query(
          `ALTER TABLE delivery_operations
           ADD CONSTRAINT delivery_operations_reservation_id_fkey
           FOREIGN KEY (reservation_id) REFERENCES pr_quota_reservations(id) ON DELETE SET NULL`,
        );
      });
    }
  });

  test('tenant mismatch and patch mismatch on reservation_id fail closed and roll back all mutations', async () => {
    const approval = await prepareApprovedPatchOnStore(store, tenantId, repoId, userId, patchA);
    const currentPeriod = utcMonthOffsetIso(0);

    await store.createTenant('Other PG Tenant', otherTenantId);
    const otherInst = await store.saveInstallation(otherTenantId, 62, 'other-org');
    await store.saveRepository(otherTenantId, otherInst.id, {
      id: 'repo_pg_other',
      githubRepoId: 299,
      fullName: 'other-org/app',
      owner: 'other-org',
      name: 'app',
      defaultBranch: 'main',
      isPrivate: false,
      isDemo: true,
    });
    await seedFindingOnStore(store, otherTenantId, 'repo_pg_other', 'finding_pg_other', 'pkg-other');
    const otherPatch = await store.savePatch(
      otherTenantId,
      'finding_pg_other',
      createTwoFilesPatch('a/index.js', 'b/index.js', 'old\n', 'other\n'),
    );

    await insertReservationRow({
      id: 'qres_pg_foreign_tenant',
      tenantId: otherTenantId,
      patchId: otherPatch.id,
      periodStart: currentPeriod,
      status: 'reserved',
    });
    await insertReservationRow({
      id: 'qres_pg_other_patch',
      tenantId,
      patchId: patchC,
      periodStart: currentPeriod,
      status: 'reserved',
    });
    await insertReservationRow({
      id: 'qres_pg_own_current',
      tenantId,
      patchId: patchA,
      periodStart: currentPeriod,
      status: 'reserved',
    });

    await store.ensureDeliveryOperation({
      tenantId,
      patchId: patchA,
      branchName: 'patchversion/pkg-a-2.0.0',
      reservationId: 'qres_pg_foreign_tenant',
      periodStart: currentPeriod,
    });

    // 1. Tenant mismatch
    let tenantErr: unknown;
    try {
      await store.savePullRequest(tenantId, {
        repositoryId: repoId,
        findingId,
        patchId: patchA,
        approvalId: approval.id,
        githubPrNumber: 602,
        githubPrUrl: 'https://example.com/pr/602',
        branchName: 'patchversion/pkg-a-2.0.0',
        commitSha: 'sha_pg_602',
      });
    } catch (err) {
      tenantErr = err;
    }

    expect(tenantErr).toBeInstanceOf(DeliveryReservationInvariantError);
    expect((tenantErr as DeliveryReservationInvariantError).reason).toBe('tenant_mismatch');
    expect(await store.getPullRequestByFinding(tenantId, findingId)).toBeNull();
    expect((await store.getFinding(tenantId, findingId))?.status).toBe('validated');
    expect((await store.getActiveApproval(tenantId, patchA))?.id).toBe(approval.id);
    expect((await readReservationRow('qres_pg_foreign_tenant'))?.status).toBe('reserved');
    expect((await readReservationRow('qres_pg_own_current'))?.status).toBe('reserved');

    // 2. Patch mismatch
    await withSchemaClient(async (client) => {
      await client.query(
        'UPDATE delivery_operations SET reservation_id = $3 WHERE tenant_id = $1 AND patch_id = $2',
        [tenantId, patchA, 'qres_pg_other_patch'],
      );
    });

    let patchErr: unknown;
    try {
      await store.savePullRequest(tenantId, {
        repositoryId: repoId,
        findingId,
        patchId: patchA,
        approvalId: approval.id,
        githubPrNumber: 603,
        githubPrUrl: 'https://example.com/pr/603',
        branchName: 'patchversion/pkg-a-2.0.0',
        commitSha: 'sha_pg_603',
      });
    } catch (err) {
      patchErr = err;
    }

    expect(patchErr).toBeInstanceOf(DeliveryReservationInvariantError);
    expect((patchErr as DeliveryReservationInvariantError).reason).toBe('patch_mismatch');
    expect(await store.getPullRequestByFinding(tenantId, findingId)).toBeNull();
    expect((await store.getFinding(tenantId, findingId))?.status).toBe('validated');
    expect((await store.getActiveApproval(tenantId, patchA))?.id).toBe(approval.id);
    expect((await readReservationRow('qres_pg_other_patch'))?.status).toBe('reserved');
    expect((await readReservationRow('qres_pg_own_current'))?.status).toBe('reserved');
  });

  test('idempotent retries preserve committed_at on existing PR and already-committed exact reservation', async () => {
    const approvalA = await prepareApprovedPatchOnStore(store, tenantId, repoId, userId, patchA);
    const currentPeriod = utcMonthOffsetIso(0);
    const prevPeriod = utcMonthOffsetIso(-1);
    const fixedCommittedAt = '2026-10-20T04:15:00.000Z';

    await insertReservationRow({
      id: 'qres_pg_already_committed',
      tenantId,
      patchId: patchA,
      periodStart: currentPeriod,
      status: 'committed',
      committedAt: fixedCommittedAt,
    });
    await insertReservationRow({
      id: 'qres_pg_unrelated_c',
      tenantId,
      patchId: patchC,
      periodStart: currentPeriod,
      status: 'reserved',
    });
    await insertReservationRow({
      id: 'qres_pg_unrelated_prev',
      tenantId,
      patchId: patchA,
      periodStart: prevPeriod,
      status: 'reserved',
    });

    await store.ensureDeliveryOperation({
      tenantId,
      patchId: patchA,
      branchName: 'patchversion/pkg-a-2.0.0',
      reservationId: 'qres_pg_already_committed',
      periodStart: currentPeriod,
    });

    const firstPr = await store.savePullRequest(tenantId, {
      repositoryId: repoId,
      findingId,
      patchId: patchA,
      approvalId: approvalA.id,
      githubPrNumber: 701,
      githubPrUrl: 'https://example.com/pr/701',
      branchName: 'patchversion/pkg-a-2.0.0',
      commitSha: 'sha_pg_701',
    });

    const afterFirst = await readReservationRow('qres_pg_already_committed');
    expect(afterFirst?.status).toBe('committed');
    expect(new Date(String(afterFirst?.committed_at)).toISOString()).toBe(fixedCommittedAt);
    expect((await readReservationRow('qres_pg_unrelated_c'))?.status).toBe('reserved');
    expect((await readReservationRow('qres_pg_unrelated_prev'))?.status).toBe('reserved');

    // Repeat call when pull_request already exists preserves committed_at
    const secondPr = await store.savePullRequest(tenantId, {
      repositoryId: repoId,
      findingId,
      patchId: patchA,
      approvalId: approvalA.id,
      githubPrNumber: 701,
      githubPrUrl: 'https://example.com/pr/701',
      branchName: 'patchversion/pkg-a-2.0.0',
      commitSha: 'sha_pg_701',
    });

    expect(secondPr.id).toBe(firstPr.id);
    const afterSecond = await readReservationRow('qres_pg_already_committed');
    expect(new Date(String(afterSecond?.committed_at)).toISOString()).toBe(fixedCommittedAt);
  });

  test('missing-operation and NULL-reference fallbacks commit only current UTC month for target patch', async () => {
    const currentPeriod = utcMonthOffsetIso(0);
    const prevPeriod = utcMonthOffsetIso(-1);

    // 1. Missing delivery_operations row
    const approvalA = await prepareApprovedPatchOnStore(store, tenantId, repoId, userId, patchA);
    await insertReservationRow({ id: 'qres_pg_a_cur', tenantId, patchId: patchA, periodStart: currentPeriod });
    await insertReservationRow({ id: 'qres_pg_a_prev', tenantId, patchId: patchA, periodStart: prevPeriod });
    await insertReservationRow({ id: 'qres_pg_b_cur', tenantId, patchId: patchB, periodStart: currentPeriod });

    await store.savePullRequest(tenantId, {
      repositoryId: repoId,
      findingId,
      patchId: patchA,
      approvalId: approvalA.id,
      githubPrNumber: 801,
      githubPrUrl: 'https://example.com/pr/801',
      branchName: 'patchversion/pkg-a-2.0.0',
      commitSha: 'sha_pg_801',
    });

    expect((await readReservationRow('qres_pg_a_cur'))?.status).toBe('committed');
    expect((await readReservationRow('qres_pg_a_prev'))?.status).toBe('reserved');
    expect((await readReservationRow('qres_pg_b_cur'))?.status).toBe('reserved');

    // 2. Operation row with NULL reservation_id
    const approvalC = await prepareApprovedPatchOnStore(store, tenantId, repoId, userId, patchC);
    await store.ensureDeliveryOperation({
      tenantId,
      patchId: patchC,
      branchName: 'patchversion/pkg-b-2.0.0',
    });
    expect((await store.getDeliveryOperation(tenantId, patchC))?.reservationId).toBeUndefined();

    await insertReservationRow({ id: 'qres_pg_c_cur', tenantId, patchId: patchC, periodStart: currentPeriod });
    await insertReservationRow({ id: 'qres_pg_c_prev', tenantId, patchId: patchC, periodStart: prevPeriod });

    await store.savePullRequest(tenantId, {
      repositoryId: repoId,
      findingId: findingIdB,
      patchId: patchC,
      approvalId: approvalC.id,
      githubPrNumber: 802,
      githubPrUrl: 'https://example.com/pr/802',
      branchName: 'patchversion/pkg-b-2.0.0',
      commitSha: 'sha_pg_802',
    });

    expect((await readReservationRow('qres_pg_c_cur'))?.status).toBe('committed');
    expect((await readReservationRow('qres_pg_c_prev'))?.status).toBe('reserved');
  });

  test('single delivery crossing UTC month boundary and cross-month retry commit exact + current retry only', async () => {
    const currentPeriod = utcMonthOffsetIso(0);
    const prevPeriod = utcMonthOffsetIso(-1);
    const twoMonthsAgo = utcMonthOffsetIso(-2);

    // 1. Single delivery crossing month boundary
    const approvalA = await prepareApprovedPatchOnStore(store, tenantId, repoId, userId, patchA);
    await insertReservationRow({ id: 'qres_pg_a_m1', tenantId, patchId: patchA, periodStart: prevPeriod });
    await insertReservationRow({ id: 'qres_pg_a_m2', tenantId, patchId: patchA, periodStart: twoMonthsAgo });
    await store.ensureDeliveryOperation({
      tenantId,
      patchId: patchA,
      branchName: 'patchversion/pkg-a-2.0.0',
      reservationId: 'qres_pg_a_m1',
      periodStart: prevPeriod,
    });

    await store.savePullRequest(tenantId, {
      repositoryId: repoId,
      findingId,
      patchId: patchA,
      approvalId: approvalA.id,
      githubPrNumber: 901,
      githubPrUrl: 'https://example.com/pr/901',
      branchName: 'patchversion/pkg-a-2.0.0',
      commitSha: 'sha_pg_901',
    });

    expect((await readReservationRow('qres_pg_a_m1'))?.status).toBe('committed');
    expect((await readReservationRow('qres_pg_a_m2'))?.status).toBe('reserved');

    // 2. Cross-month retry (original prevPeriod + current retry + older M-2 + unrelated patchB)
    const approvalC = await prepareApprovedPatchOnStore(store, tenantId, repoId, userId, patchC);
    await insertReservationRow({ id: 'qres_pg_c_m1', tenantId, patchId: patchC, periodStart: prevPeriod });
    await insertReservationRow({ id: 'qres_pg_c_cur_retry', tenantId, patchId: patchC, periodStart: currentPeriod });
    await insertReservationRow({ id: 'qres_pg_c_m2', tenantId, patchId: patchC, periodStart: twoMonthsAgo });
    await insertReservationRow({ id: 'qres_pg_b_untouched', tenantId, patchId: patchB, periodStart: currentPeriod });
    await store.ensureDeliveryOperation({
      tenantId,
      patchId: patchC,
      branchName: 'patchversion/pkg-b-2.0.0',
      reservationId: 'qres_pg_c_m1',
      periodStart: prevPeriod,
    });

    await store.savePullRequest(tenantId, {
      repositoryId: repoId,
      findingId: findingIdB,
      patchId: patchC,
      approvalId: approvalC.id,
      githubPrNumber: 902,
      githubPrUrl: 'https://example.com/pr/902',
      branchName: 'patchversion/pkg-b-2.0.0',
      commitSha: 'sha_pg_902',
    });

    expect((await readReservationRow('qres_pg_c_m1'))?.status).toBe('committed');
    expect((await readReservationRow('qres_pg_c_cur_retry'))?.status).toBe('committed');
    expect((await readReservationRow('qres_pg_c_m2'))?.status).toBe('reserved');
    expect((await readReservationRow('qres_pg_b_untouched'))?.status).toBe('reserved');
  });

  test('operation_ownership_mismatch fails closed and rolls back complete transaction', async () => {
    const approval = await prepareApprovedPatchOnStore(store, tenantId, repoId, userId, patchA);
    const currentPeriod = utcMonthOffsetIso(0);

    await insertReservationRow({
      id: 'qres_pg_op_mismatch_cur',
      tenantId,
      patchId: patchA,
      periodStart: currentPeriod,
      status: 'reserved',
    });

    await store.ensureDeliveryOperation({
      tenantId,
      patchId: patchA,
      branchName: 'patchversion/pkg-a-2.0.0',
      reservationId: 'qres_pg_op_mismatch_cur',
      periodStart: currentPeriod,
    });

    // Point delivery_operations.finding_id at another valid finding in the same tenant to trigger ownership mismatch.
    await withSchemaClient(async (client) => {
      await client.query(
        'UPDATE delivery_operations SET finding_id = $3 WHERE tenant_id = $1 AND patch_id = $2',
        [tenantId, patchA, findingIdB],
      );
    });

    let caught: unknown;
    try {
      await store.savePullRequest(tenantId, {
        repositoryId: repoId,
        findingId,
        patchId: patchA,
        approvalId: approval.id,
        githubPrNumber: 905,
        githubPrUrl: 'https://example.com/pr/905',
        branchName: 'patchversion/pkg-a-2.0.0',
        commitSha: 'sha_pg_905',
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(DeliveryReservationInvariantError);
    expect((caught as DeliveryReservationInvariantError).reason).toBe('operation_ownership_mismatch');

    await withSchemaClient(async (client) => {
      const prCount = await client.query<{ count: string }>(
        'SELECT COUNT(*)::text AS count FROM pull_requests WHERE tenant_id = $1',
        [tenantId],
      );
      expect(prCount.rows[0].count).toBe('0');

      const fRes = await client.query<{ status: string }>(
        'SELECT status FROM findings WHERE tenant_id = $1 AND id = $2',
        [tenantId, findingId],
      );
      expect(fRes.rows[0].status).toBe('validated');

      const aRes = await client.query<{ status: string }>(
        'SELECT status FROM approvals WHERE tenant_id = $1 AND id = $2',
        [tenantId, approval.id],
      );
      expect(aRes.rows[0].status).toBe('active');
    });

    const resRow = await readReservationRow('qres_pg_op_mismatch_cur');
    expect(resRow?.status).toBe('reserved');
    expect(resRow?.committed_at).toBeNull();
  });

  test('same-month released exact reservation remains released after savePullRequest', async () => {
    const approvalA = await prepareApprovedPatchOnStore(store, tenantId, repoId, userId, patchA);
    const currentPeriod = utcMonthOffsetIso(0);

    await insertReservationRow({
      id: 'qres_pg_same_month_released',
      tenantId,
      patchId: patchA,
      periodStart: currentPeriod,
      status: 'released',
    });
    await insertReservationRow({
      id: 'qres_pg_same_month_unrelated',
      tenantId,
      patchId: patchC,
      periodStart: currentPeriod,
      status: 'reserved',
    });

    await store.ensureDeliveryOperation({
      tenantId,
      patchId: patchA,
      branchName: 'patchversion/pkg-a-2.0.0',
      reservationId: 'qres_pg_same_month_released',
      periodStart: currentPeriod,
    });

    const pr = await store.savePullRequest(tenantId, {
      repositoryId: repoId,
      findingId,
      patchId: patchA,
      approvalId: approvalA.id,
      githubPrNumber: 906,
      githubPrUrl: 'https://example.com/pr/906',
      branchName: 'patchversion/pkg-a-2.0.0',
      commitSha: 'sha_pg_906',
    });

    expect(pr.patchId).toBe(patchA);
    expect((await store.getPullRequestByFinding(tenantId, findingId))?.id).toBe(pr.id);
    const releasedRow = await readReservationRow('qres_pg_same_month_released');
    expect(releasedRow?.status).toBe('released');
    expect(releasedRow?.committed_at).toBeNull();
    expect((await readReservationRow('qres_pg_same_month_unrelated'))?.status).toBe('reserved');
  });

  test('previous-month released exact reservation stays released while current-month reserved retry is committed', async () => {
    const approvalC = await prepareApprovedPatchOnStore(store, tenantId, repoId, userId, patchC);
    const currentPeriod = utcMonthOffsetIso(0);
    const prevPeriod = utcMonthOffsetIso(-1);
    const twoMonthsAgo = utcMonthOffsetIso(-2);

    await insertReservationRow({
      id: 'qres_pg_prev_released',
      tenantId,
      patchId: patchC,
      periodStart: prevPeriod,
      status: 'released',
    });
    await insertReservationRow({
      id: 'qres_pg_cur_retry_after_release',
      tenantId,
      patchId: patchC,
      periodStart: currentPeriod,
      status: 'reserved',
    });
    await insertReservationRow({
      id: 'qres_pg_older_m2_untouched',
      tenantId,
      patchId: patchC,
      periodStart: twoMonthsAgo,
      status: 'reserved',
    });
    await insertReservationRow({
      id: 'qres_pg_other_patch_cur',
      tenantId,
      patchId: patchB,
      periodStart: currentPeriod,
      status: 'reserved',
    });

    await store.ensureDeliveryOperation({
      tenantId,
      patchId: patchC,
      branchName: 'patchversion/pkg-b-2.0.0',
      reservationId: 'qres_pg_prev_released',
      periodStart: prevPeriod,
    });

    const pr = await store.savePullRequest(tenantId, {
      repositoryId: repoId,
      findingId: findingIdB,
      patchId: patchC,
      approvalId: approvalC.id,
      githubPrNumber: 907,
      githubPrUrl: 'https://example.com/pr/907',
      branchName: 'patchversion/pkg-b-2.0.0',
      commitSha: 'sha_pg_907',
    });

    expect(pr.patchId).toBe(patchC);
    expect((await store.getPullRequestByFinding(tenantId, findingIdB))?.id).toBe(pr.id);
    const oldRow = await readReservationRow('qres_pg_prev_released');
    expect(oldRow?.status).toBe('released');
    expect(oldRow?.committed_at).toBeNull();
    const retryRow = await readReservationRow('qres_pg_cur_retry_after_release');
    expect(retryRow?.status).toBe('committed');
    expect(retryRow?.committed_at).not.toBeNull();
    expect((await readReservationRow('qres_pg_older_m2_untouched'))?.status).toBe('reserved');
    expect((await readReservationRow('qres_pg_other_patch_cur'))?.status).toBe('reserved');
  });

  test('concurrent sibling-patch savePullRequest produces one winner and one PatchPrConflictError (never 25P02)', async () => {
    const currentPeriod = utcMonthOffsetIso(0);
    const approvalA = await prepareApprovedPatchOnStore(store, tenantId, repoId, userId, patchA);
    const approvalB = await prepareApprovedPatchOnStore(store, tenantId, repoId, userId, patchB);

    await insertReservationRow({ id: 'qres_race_a', tenantId, patchId: patchA, periodStart: currentPeriod });
    await insertReservationRow({ id: 'qres_race_b', tenantId, patchId: patchB, periodStart: currentPeriod });

    const storeA = new PostgresStore({ pool, schema: testSchema });
    const storeB = new PostgresStore({ pool, schema: testSchema });

    const settled = await Promise.allSettled([
      storeA.savePullRequest(tenantId, {
        repositoryId: repoId,
        findingId,
        patchId: patchA,
        approvalId: approvalA.id,
        githubPrNumber: 1001,
        githubPrUrl: 'https://example.com/pr/1001',
        branchName: 'patchversion/pkg-a-2.0.0',
        commitSha: 'sha_race_a',
      }),
      storeB.savePullRequest(tenantId, {
        repositoryId: repoId,
        findingId,
        patchId: patchB,
        approvalId: approvalB.id,
        githubPrNumber: 1002,
        githubPrUrl: 'https://example.com/pr/1002',
        branchName: 'patchversion/pkg-a-2.0.0',
        commitSha: 'sha_race_b',
      }),
    ]);

    const fulfilled = settled.filter(r => r.status === 'fulfilled');
    const rejected = settled.filter(r => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    const winner = (fulfilled[0] as PromiseFulfilledResult<{ id: string; patchId: string }>).value;
    const loserReason = (rejected[0] as PromiseRejectedResult).reason;
    expect(loserReason).toBeInstanceOf(PatchPrConflictError);
    expect((loserReason as { code?: string }).code).toBe('PATCH_PR_CONFLICT');
    expect((loserReason as { code?: string }).code).not.toBe('25P02');

    const winnerResId = winner.patchId === patchA ? 'qres_race_a' : 'qres_race_b';
    const loserResId = winner.patchId === patchA ? 'qres_race_b' : 'qres_race_a';
    const loserPatchId = winner.patchId === patchA ? patchB : patchA;

    expect((await readReservationRow(winnerResId))?.status).toBe('committed');
    expect((await readReservationRow(loserResId))?.status).toBe('reserved');
    expect(await store.getActiveApproval(tenantId, loserPatchId)).not.toBeNull();
  });

  test('canonical lock order and real PostgreSQL 23505 savepoint recovery prevent 25P02 and roll back approval', async () => {
    const approvalA = await prepareApprovedPatchOnStore(store, tenantId, repoId, userId, patchA);
    const approvalB = await prepareApprovedPatchOnStore(store, tenantId, repoId, userId, patchB);

    // Record transactional SQL order via a store-scoped proxy pool (leaves pool.query intact and restores client on release)
    const observedQueries: string[] = [];
    const recordingPool = {
      query: pool.query.bind(pool),
      connect: async () => {
        const client = await pool.connect();
        const origQuery = client.query.bind(client);
        const origRelease = client.release.bind(client);
        (client as unknown as { query: typeof client.query }).query = ((text: unknown, params?: unknown) => {
          if (typeof text === 'string') {
            observedQueries.push(text.replace(/\s+/g, ' ').trim());
          }
          return (origQuery as (t: unknown, p?: unknown) => unknown)(text, params);
        }) as typeof client.query;
        client.release = ((err?: boolean | Error) => {
          (client as unknown as { query: typeof client.query }).query = origQuery;
          client.release = origRelease;
          return origRelease(err);
        }) as typeof client.release;
        return client;
      },
    } as unknown as Pool;

    const recordingStore = new PostgresStore({ pool: recordingPool });
    const prA = await recordingStore.savePullRequest(tenantId, {
      repositoryId: repoId,
      findingId,
      patchId: patchA,
      approvalId: approvalA.id,
      githubPrNumber: 1101,
      githubPrUrl: 'https://example.com/pr/1101',
      branchName: 'patchversion/pkg-a-2.0.0',
      commitSha: 'sha_1101',
    });
    const winnerPrId = prA.id;

    const idxTenantLock = observedQueries.findIndex(q => /FROM tenants WHERE id = \$1 FOR UPDATE/i.test(q));
    const idxFindingLock = observedQueries.findIndex(q => /FROM findings WHERE tenant_id = \$1 AND id = \$2 FOR UPDATE/i.test(q));
    const idxOpSavepoint = observedQueries.indexOf('SAVEPOINT sp_save_pr_op_lock');
    const idxOpLock = observedQueries.findIndex(q => /FROM delivery_operations WHERE tenant_id = \$1 AND patch_id = \$2 FOR UPDATE/i.test(q));
    const idxApprovalLock = observedQueries.findIndex(q => /FROM approvals WHERE id = \$1 AND tenant_id = \$2 FOR UPDATE/i.test(q));
    expect(idxTenantLock).toBeGreaterThan(-1);
    expect(idxFindingLock).toBeGreaterThan(idxTenantLock);
    expect(idxOpSavepoint).toBeGreaterThan(idxFindingLock);
    expect(idxOpLock).toBeGreaterThan(idxOpSavepoint);
    expect(idxApprovalLock).toBeGreaterThan(idxOpLock);

    // Force sibling patchB past the pre-insert finding check so real PostgreSQL raises 23505 on INSERT INTO pull_requests
    let skippedPreInsertCheck = false;
    const race23505Pool = {
      query: pool.query.bind(pool),
      connect: async () => {
        const client = await pool.connect();
        const origQuery = client.query.bind(client);
        const origRelease = client.release.bind(client);
        (client as unknown as { query: typeof client.query }).query = (async (text: unknown, params?: unknown) => {
          if (
            !skippedPreInsertCheck &&
            typeof text === 'string' &&
            /SELECT id, patch_id FROM pull_requests WHERE tenant_id = \$1 AND finding_id = \$2/i.test(text)
          ) {
            skippedPreInsertCheck = true;
            return { rows: [], rowCount: 0 };
          }
          return (origQuery as (t: unknown, p?: unknown) => Promise<unknown>)(text, params);
        }) as typeof client.query;
        client.release = ((err?: boolean | Error) => {
          (client as unknown as { query: typeof client.query }).query = origQuery;
          client.release = origRelease;
          return origRelease(err);
        }) as typeof client.release;
        return client;
      },
    } as unknown as Pool;

    const raceStore = new PostgresStore({ pool: race23505Pool });
    let conflictErr: unknown;
    try {
      await raceStore.savePullRequest(tenantId, {
        repositoryId: repoId,
        findingId,
        patchId: patchB,
        approvalId: approvalB.id,
        githubPrNumber: 1102,
        githubPrUrl: 'https://example.com/pr/1102',
        branchName: 'patchversion/pkg-a-2.0.0',
        commitSha: 'sha_1102',
      });
    } catch (err) {
      conflictErr = err;
    }

    expect(skippedPreInsertCheck).toBe(true);
    expect(conflictErr).toBeInstanceOf(PatchPrConflictError);
    expect((conflictErr as PatchPrConflictError).existingPullRequestId).toBe(winnerPrId);
    expect((conflictErr as { code?: string }).code).not.toBe('25P02');

    // Approval update before INSERT must have rolled back cleanly
    expect((await store.getActiveApproval(tenantId, patchB))?.id).toBe(approvalB.id);
  }, 15_000);

  test('pre-006 schema (migrations 001–005 only) completes savePullRequest cleanly via 42P01 savepoints', async () => {
    const legacySchema = `patchbay_s5_b1_005_${crypto.randomBytes(4).toString('hex')}`;
    const setupClient = await pool.connect();
    try {
      await setupClient.query(`CREATE SCHEMA ${legacySchema};`);
    } finally {
      setupClient.release();
    }

    const legacyPool = new Pool({
      connectionString,
      max: 4,
      options: `-c search_path=${legacySchema},public`,
    });

    try {
      const migs = loadMigrationFiles().filter(m => Number(m.version) <= 5);
      expect(migs.map(m => m.version)).toEqual(['001', '002', '003', '004', '005']);

      const client = await legacyPool.connect();
      try {
        await client.query(`SET search_path TO ${legacySchema}, public;`);
        for (const m of migs) {
          await client.query(m.sql);
        }
        const tablesRes = await client.query<{ table_name: string }>(
          `SELECT table_name FROM information_schema.tables
           WHERE table_schema = $1 AND table_name IN ('delivery_operations', 'pr_quota_reservations')`,
          [legacySchema],
        );
        expect(tablesRes.rows).toHaveLength(0);
      } finally {
        client.release();
      }

      const legacyStore = new PostgresStore({ pool: legacyPool, schema: legacySchema });
      await legacyStore.createTenant('Legacy 005', 'ten_005');
      await legacyStore.createUser('ten_005', 'u005@example.com', 'owner', 'u005', undefined, 'usr_005');
      const inst = await legacyStore.saveInstallation('ten_005', 505, 'legacy-org');
      await legacyStore.saveRepository('ten_005', inst.id, {
        id: 'repo_005',
        githubRepoId: 5050,
        fullName: 'legacy-org/app',
        owner: 'legacy-org',
        name: 'app',
        defaultBranch: 'main',
        isPrivate: false,
        isDemo: true,
      });
      await seedFindingOnStore(legacyStore, 'ten_005', 'repo_005', 'finding_005', 'pkg-005');
      const legacyPatch = await legacyStore.savePatch(
        'ten_005',
        'finding_005',
        createTwoFilesPatch('a/index.js', 'b/index.js', 'old\n', '005\n'),
      );
      const approval = await prepareApprovedPatchOnStore(
        legacyStore,
        'ten_005',
        'repo_005',
        'usr_005',
        legacyPatch.id,
      );

      const saved = await legacyStore.savePullRequest('ten_005', {
        repositoryId: 'repo_005',
        findingId: 'finding_005',
        patchId: legacyPatch.id,
        approvalId: approval.id,
        githubPrNumber: 1205,
        githubPrUrl: 'https://example.com/pr/1205',
        branchName: 'patchversion/pkg-005-2.0.0',
        commitSha: 'sha_1205',
      });

      expect(saved.githubPrNumber).toBe(1205);
      expect((await legacyStore.getFinding('ten_005', 'finding_005'))?.status).toBe('pr_created');
      expect(await legacyStore.getActiveApproval('ten_005', legacyPatch.id)).toBeNull();
    } finally {
      const cleanupClient = await legacyPool.connect();
      try {
        await cleanupClient.query(`DROP SCHEMA IF EXISTS ${legacySchema} CASCADE;`);
      } finally {
        cleanupClient.release();
        await legacyPool.end();
      }
    }
  }, 20_000);

  test('006-only schema (delivery_operations without reservation_id) commits only current-month reservation cleanly', async () => {
    const schema006 = `patchbay_s5_b1_006_${crypto.randomBytes(4).toString('hex')}`;
    const setupClient = await pool.connect();
    try {
      await setupClient.query(`CREATE SCHEMA ${schema006};`);
    } finally {
      setupClient.release();
    }

    const pool006 = new Pool({
      connectionString,
      max: 4,
      options: `-c search_path=${schema006},public`,
    });

    try {
      const migs = loadMigrationFiles().filter(m => Number(m.version) <= 6);
      expect(migs.map(m => m.version)).toEqual(['001', '002', '003', '004', '005', '006']);

      const client = await pool006.connect();
      try {
        await client.query(`SET search_path TO ${schema006}, public;`);
        for (const m of migs) {
          await client.query(m.sql);
        }
        const colRes = await client.query<{ column_name: string }>(
          `SELECT column_name FROM information_schema.columns
           WHERE table_schema = $1 AND table_name = 'delivery_operations' AND column_name = 'reservation_id'`,
          [schema006],
        );
        expect(colRes.rows).toHaveLength(0);
      } finally {
        client.release();
      }

      const store006 = new PostgresStore({ pool: pool006, schema: schema006 });
      await store006.createTenant('Schema 006', 'ten_006');
      await store006.updateTenantPlan('ten_006', 'developer');
      await store006.createUser('ten_006', 'u006@example.com', 'owner', 'u006', undefined, 'usr_006');
      const inst = await store006.saveInstallation('ten_006', 606, 'org-006');
      await store006.saveRepository('ten_006', inst.id, {
        id: 'repo_006',
        githubRepoId: 6060,
        fullName: 'org-006/app',
        owner: 'org-006',
        name: 'app',
        defaultBranch: 'main',
        isPrivate: false,
        isDemo: true,
      });
      await seedFindingOnStore(store006, 'ten_006', 'repo_006', 'finding_006', 'pkg-006');
      const patch006 = await store006.savePatch(
        'ten_006',
        'finding_006',
        createTwoFilesPatch('a/index.js', 'b/index.js', 'old\n', '006\n'),
      );
      const approval = await prepareApprovedPatchOnStore(
        store006,
        'ten_006',
        'repo_006',
        'usr_006',
        patch006.id,
      );

      const currentPeriod = utcMonthOffsetIso(0);
      const prevPeriod = utcMonthOffsetIso(-1);
      const seedClient = await pool006.connect();
      try {
        await seedClient.query(`SET search_path TO ${schema006}, public;`);
        await seedClient.query(
          `INSERT INTO delivery_operations
             (id, tenant_id, finding_id, patch_id, repository_id, branch_name, status)
           VALUES ('dop_006', 'ten_006', 'finding_006', $1, 'repo_006', 'patchversion/pkg-006-2.0.0', 'remote_pr_opened')`,
          [patch006.id],
        );
        await seedClient.query(
          `INSERT INTO pr_quota_reservations
             (id, tenant_id, patch_id, period_start, status, worker_id, created_at, expires_at)
           VALUES
             ('qres_006_cur', 'ten_006', $1, $2::timestamptz, 'reserved', 'w006', NOW(), NOW() + INTERVAL '5 minutes'),
             ('qres_006_prev', 'ten_006', $1, $3::timestamptz, 'reserved', 'w006', NOW(), NOW() + INTERVAL '5 minutes')`,
          [patch006.id, currentPeriod, prevPeriod],
        );
      } finally {
        seedClient.release();
      }

      const saved = await store006.savePullRequest('ten_006', {
        repositoryId: 'repo_006',
        findingId: 'finding_006',
        patchId: patch006.id,
        approvalId: approval.id,
        githubPrNumber: 1206,
        githubPrUrl: 'https://example.com/pr/1206',
        branchName: 'patchversion/pkg-006-2.0.0',
        commitSha: 'sha_1206',
      });
      expect(saved.githubPrNumber).toBe(1206);

      const verifyClient = await pool006.connect();
      try {
        await verifyClient.query(`SET search_path TO ${schema006}, public;`);
        const res = await verifyClient.query<{ id: string; status: string }>(
          'SELECT id, status FROM pr_quota_reservations WHERE tenant_id = $1 ORDER BY id ASC',
          ['ten_006'],
        );
        expect(res.rows).toEqual([
          { id: 'qres_006_cur', status: 'committed' },
          { id: 'qres_006_prev', status: 'reserved' },
        ]);
      } finally {
        verifyClient.release();
      }
    } finally {
      const cleanupClient = await pool006.connect();
      try {
        await cleanupClient.query(`DROP SCHEMA IF EXISTS ${schema006} CASCADE;`);
      } finally {
        cleanupClient.release();
        await pool006.end();
      }
    }
  }, 20_000);
});

describe('claimDelivery PostgreSQL concurrency gate', () => {
  test('documents skip when disposable local DATABASE_URL is unset', () => {
    if (!connectionString) {
      expect(connectionString).toBe('');
    } else {
      expect(connectionString.length).toBeGreaterThan(0);
    }
  });
});
