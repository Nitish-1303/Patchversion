import { Pool } from 'pg';
import crypto from 'crypto';
import { createRequire } from 'module';
import { createTwoFilesPatch } from 'diff';
import { PostgresStore } from '../src/db/postgres-store';
import { QuotaExceededError } from '../src/billing/quota';
import {
  DeliveryOperationLeaseError,
  shouldRetainQuotaAgainstDeliveryOperation,
} from '../src/db/delivery-operation';
import { isQualifiedIsolationActive } from '../src/sandbox/provider-adapter';

const { assertDisposableLocalDatabase } = createRequire(__filename)(
  '../../../scripts/hosted-db-guard.js',
) as { assertDisposableLocalDatabase: (value: string) => string };

/**
 * Live multi-connection PostgreSQL evidence for S5.3 identity invariants:
 * - expected_commit_sha from our commit is not overwritten by observed remote SHA
 * - identity mismatch → unresolved_manual_review retains quota
 * - concurrent workers cannot both hold the adopt lease
 *
 * Disposable local patchbay_test only — never Neon / hosted.
 */
const connectionString = assertDisposableLocalDatabase(
  process.env.DATABASE_URL || process.env.POSTGRES_URL || '',
);

const describeLive = connectionString ? describe : describe.skip;

describeLive('S5.3 identity — live PostgreSQL multi-connection', () => {
  let pool: Pool;
  let testSchema: string;
  let store: PostgresStore;

  const tenantId = 'ten_s53_live';
  const userId = 'usr_s53_live';
  const repoId = 'repo_s53_live';
  const findingId = 'finding_s53_live';
  let patchId = '';

  async function withSearchPath<T>(
    fn: (client: import('pg').PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query(`SET search_path TO ${testSchema}, public;`);
      return await fn(client);
    } finally {
      client.release();
    }
  }

  beforeAll(async () => {
    if (!connectionString) return;

    const parsed = new URL(connectionString.replace(/^postgres:\/\//i, 'postgresql://'));
    expect(['127.0.0.1', 'localhost', '::1']).toContain(parsed.hostname);
    expect(parsed.port || '5432').toBe('5432');
    expect(decodeURIComponent(parsed.pathname.replace(/^\//, ''))).toBe('patchbay_test');

    pool = new Pool({ connectionString, max: 8 });
    const schemaSuffix = crypto.randomBytes(4).toString('hex');
    testSchema = `patchbay_s53_identity_${schemaSuffix}`;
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
    expect(isQualifiedIsolationActive()).toBe(false);
    await store.createTenant('S53 Live', tenantId);
    await store.updateTenantPlan(tenantId, 'developer');
    await store.createUser(tenantId, 's53live@example.com', 'owner', 's53-live', undefined, userId);
    const inst = await store.saveInstallation(tenantId, 53, 'acme');
    await store.saveRepository(tenantId, inst.id, {
      id: repoId,
      githubRepoId: 53,
      fullName: 'acme/app',
      owner: 'acme',
      name: 'app',
      defaultBranch: 'main',
      isPrivate: false,
      isDemo: true,
    });
    const change = {
      id: 'change_s53_live',
      packageName: 'lodash',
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
      id: findingId,
      packageName: 'lodash',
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
    const diff = createTwoFilesPatch('a/index.js', 'b/index.js', 'old\n', 'new\n');
    const patch = await store.savePatch(tenantId, findingId, diff);
    patchId = patch.id;
  });

  afterEach(async () => {
    await withSearchPath(async (client) => {
      await client.query('DELETE FROM pr_quota_reservations WHERE tenant_id = $1', [tenantId]);
      await client.query('DELETE FROM delivery_operations WHERE tenant_id = $1', [tenantId]);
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
    });
  });

  test('expected_commit_sha from own commit is not overwritten when adopting without passing expected', async () => {
    const ours = 'sha_our_commit_s53';
    const remoteObserved = 'sha_remote_observed_should_not_win';

    expect(await store.claimDelivery(tenantId, patchId, 'worker-a', 180)).toBe(true);
    await store.ensureDeliveryOperation({
      tenantId,
      patchId,
      branchName: 'patchversion/lodash-2.0.0',
      githubInstallationId: 53,
    });
    await store.acquireDeliveryOperationLease({
      tenantId,
      patchId,
      workerId: 'worker-a',
      leaseSeconds: 180,
    });
    await store.transitionDeliveryOperation({
      tenantId,
      patchId,
      workerId: 'worker-a',
      fromStatus: 'claimed',
      toStatus: 'remote_branch_ensured',
      expectedCommitSha: ours,
    });

    // Adopt path records observed commitSha only — omit expectedCommitSha on purpose.
    await store.transitionDeliveryOperation({
      tenantId,
      patchId,
      workerId: 'worker-a',
      fromStatus: 'remote_branch_ensured',
      toStatus: 'remote_pr_opened',
      githubPrNumber: 77,
      githubPrUrl: 'https://github.com/acme/app/pull/77',
      commitSha: remoteObserved,
      reconcileStatus: 'matched',
    });

    const op = await store.getDeliveryOperation(tenantId, patchId);
    expect(op?.expectedCommitSha).toBe(ours);
    expect(op?.expectedCommitSha).not.toBe(remoteObserved);
    expect(op?.commitSha).toBe(remoteObserved);
  });

  test('identity mismatch → unresolved_manual_review retains reservation under concurrent sweep', async () => {
    const ours = 'sha_ours_mismatch';
    expect(await store.claimDelivery(tenantId, patchId, 'worker-a', 180)).toBe(true);
    await store.ensureDeliveryOperation({
      tenantId,
      patchId,
      branchName: 'patchversion/lodash-2.0.0',
      githubInstallationId: 53,
    });
    await store.acquireDeliveryOperationLease({
      tenantId,
      patchId,
      workerId: 'worker-a',
      leaseSeconds: 180,
    });
    await store.transitionDeliveryOperation({
      tenantId,
      patchId,
      workerId: 'worker-a',
      fromStatus: 'claimed',
      toStatus: 'failed_needs_reconcile',
      expectedCommitSha: ours,
      lastErrorCode: 'pr_identity_head_sha_mismatch',
      reconcileStatus: 'mismatched',
      incrementAttempt: true,
    });
    await store.transitionDeliveryOperation({
      tenantId,
      patchId,
      workerId: 'worker-a',
      fromStatus: 'failed_needs_reconcile',
      toStatus: 'unresolved_manual_review',
      lastErrorCode: 'pr_identity_head_sha_mismatch',
      reconcileStatus: 'mismatched',
    });

    const op = await store.getDeliveryOperation(tenantId, patchId);
    expect(op?.status).toBe('unresolved_manual_review');
    expect(op?.expectedCommitSha).toBe(ours);
    expect(shouldRetainQuotaAgainstDeliveryOperation(op)).toBe(true);

    const reservation = await withSearchPath(async (client) => {
      const res = await client.query<{ id: string; status: string }>(
        `SELECT id, status FROM pr_quota_reservations
         WHERE tenant_id = $1 AND patch_id = $2 AND status = 'reserved'
         ORDER BY created_at DESC LIMIT 1`,
        [tenantId, patchId],
      );
      return res.rows[0];
    });
    expect(reservation?.status).toBe('reserved');

    // Expire reservation clock; period sweep via other-patch claim must still retain.
    await withSearchPath(async (client) => {
      await client.query(
        `UPDATE pr_quota_reservations SET expires_at = NOW() - INTERVAL '1 minute'
         WHERE id = $1`,
        [reservation!.id],
      );
      await client.query(
        `UPDATE delivery_claims SET expires_at = NOW() - INTERVAL '1 minute', status = 'released'
         WHERE tenant_id = $1 AND patch_id = $2`,
        [tenantId, patchId],
      );
    });

    const otherDiff = createTwoFilesPatch('a/y.js', 'b/y.js', 'a\n', 'b\n');
    const otherFindingId = 'finding_s53_live_b';
    await store.saveFinding(tenantId, repoId, {
      id: otherFindingId,
      packageName: 'ramda',
      fromVersion: '1.0.0',
      toVersion: '2.0.0',
      isBreaking: true,
      changeRecord: {
        id: 'change_s53_b',
        packageName: 'ramda',
        ecosystem: 'npm',
        fromVersion: '1.0.0',
        toVersion: '2.0.0',
        detectedAt: new Date().toISOString(),
        source: 'registry',
        sourceUrl: 'https://example.com',
        rawNotes: 'break',
        classification: {
          isBreaking: true,
          confidence: 1,
          affectedExports: [],
          reason: 'break',
        },
        severity: 'breaking',
      },
      impactAnalysis: {
        changeId: 'change_s53_b',
        repoId,
        affectedCallSites: [],
        unaffectedCallSites: [],
        coveragePercent: 100,
        analyzedAt: new Date().toISOString(),
      },
      status: 'validated',
    });
    const otherPatch = await store.savePatch(tenantId, otherFindingId, otherDiff);
    const storeB = new PostgresStore({ pool, schema: testSchema });
    // Batch 4A: expired M5-retained unresolved_manual_review reservation still counts toward held quota.
    await expect(
      storeB.claimDelivery(tenantId, otherPatch.id, 'worker-sweep', 180),
    ).rejects.toBeInstanceOf(QuotaExceededError);

    const after = await withSearchPath(async (client) => {
      const res = await client.query<{ id: string; status: string }>(
        `SELECT id, status FROM pr_quota_reservations WHERE id = $1`,
        [reservation!.id],
      );
      return res.rows[0];
    });
    expect(after?.id).toBe(reservation!.id);
    expect(after?.status).toBe('reserved');
  });

  test('concurrent adopt lease: second worker cannot transition while first holds lease', async () => {
    expect(await store.claimDelivery(tenantId, patchId, 'worker-a', 180)).toBe(true);
    await store.ensureDeliveryOperation({
      tenantId,
      patchId,
      branchName: 'patchversion/lodash-2.0.0',
      githubInstallationId: 53,
    });
    await store.acquireDeliveryOperationLease({
      tenantId,
      patchId,
      workerId: 'worker-a',
      leaseSeconds: 180,
    });
    await store.transitionDeliveryOperation({
      tenantId,
      patchId,
      workerId: 'worker-a',
      fromStatus: 'claimed',
      toStatus: 'remote_branch_ensured',
      expectedCommitSha: 'sha_concurrent',
    });

    const storeB = new PostgresStore({ pool, schema: testSchema });
    await expect(
      storeB.acquireDeliveryOperationLease({
        tenantId,
        patchId,
        workerId: 'worker-b',
        leaseSeconds: 180,
      }),
    ).rejects.toBeInstanceOf(DeliveryOperationLeaseError);

    await expect(
      storeB.transitionDeliveryOperation({
        tenantId,
        patchId,
        workerId: 'worker-b',
        fromStatus: 'remote_branch_ensured',
        toStatus: 'remote_pr_opened',
        githubPrNumber: 1,
        githubPrUrl: 'https://github.com/acme/app/pull/1',
        commitSha: 'sha_concurrent',
      }),
    ).rejects.toBeInstanceOf(DeliveryOperationLeaseError);

    const op = await store.getDeliveryOperation(tenantId, patchId);
    expect(op?.expectedCommitSha).toBe('sha_concurrent');
    expect(op?.status).toBe('remote_branch_ensured');
    expect(op?.githubPrNumber).toBeUndefined();
  });
});
