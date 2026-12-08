import { Pool } from 'pg';
import crypto from 'crypto';
import { createRequire } from 'module';
import { createTwoFilesPatch } from 'diff';
import { PostgresStore } from '../src/db/postgres-store';
import { GitHubClient } from '../src/github/client';
import { OfflineMockTransport } from '../src';
import { WorkflowOrchestrator } from '../src/jobs/orchestrator';
import { QuotaExceededError, nextUtcMonthStart, startOfUtcMonth } from '../src/billing/quota';
import { DeliveryReservationInvariantError } from '../src/jobs/delivery-errors';

const { assertDisposableLocalDatabase } = createRequire(__filename)(
  '../../../scripts/hosted-db-guard.js',
) as { assertDisposableLocalDatabase: (value: string) => string };

/**
 * Batch 4A — Live multi-connection PostgreSQL strict UTC monthly quota isolation
 * and worker-takeover / delivery-claim safeguard tests.
 *
 * Uses ONLY the disposable local patchbay_test database (never Neon / hosted).
 * Uses genuinely independent pg.Pool instances (poolAdmin, poolA, poolB) with
 * verified distinct pg_backend_pid() values.
 */
const connectionString = assertDisposableLocalDatabase(
  process.env.DATABASE_URL || process.env.POSTGRES_URL || '',
);

const describeLive = connectionString ? describe : describe.skip;

function previousUtcMonthStart(now = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1, 0, 0, 0, 0));
}

describeLive('Batch 4A: live multi-connection PostgreSQL monthly quota isolation', () => {
  let poolAdmin: Pool;
  let poolA: Pool;
  let poolB: Pool;
  let testSchema: string;
  let storeAdmin: PostgresStore;
  let storeA: PostgresStore;
  let storeB: PostgresStore;

  const tenantId = 'ten_b4a_pg';
  const foreignTenantId = 'ten_b4a_pg_foreign';
  const userId = 'usr_b4a_pg';
  const repoId = 'repo_b4a_pg';
  const currentMonth = startOfUtcMonth();
  const currentMonthIso = currentMonth.toISOString();
  const prevMonth = previousUtcMonthStart();
  const prevMonthIso = prevMonth.toISOString();

  async function withAdmin<T>(fn: (client: import('pg').PoolClient) => Promise<T>): Promise<T> {
    const client = await poolAdmin.connect();
    try {
      await client.query(`SET search_path TO ${testSchema}, public;`);
      return await fn(client);
    } finally {
      client.release();
    }
  }

  function makeMockGithub() {
    let prCreateCount = 0;
    const github = new GitHubClient(
      { appId: '1', privateKey: 'x', webhookSecret: 's' },
      new OfflineMockTransport(),
    );
    jest.spyOn(github, 'isConfigured').mockReturnValue(false);
    jest.spyOn(github, 'getBranchHeadSha').mockResolvedValue('base_sha_pg');
    jest.spyOn(github, 'createBranch').mockResolvedValue(undefined as never);
    jest.spyOn(github, 'commitPatchToBranch').mockResolvedValue({
      commitSha: 'commit_sha_pg',
      files: ['index.js'],
    } as never);
    jest.spyOn(github, 'findPullRequestsByBranch').mockResolvedValue({
      status: 'complete',
      candidates: [],
      pagesFetched: 1,
    });
    jest.spyOn(github, 'createPullRequest').mockImplementation(async () => {
      prCreateCount += 1;
      return {
        number: 500 + prCreateCount,
        url: `https://api.github.com/repos/acme/app/pulls/${500 + prCreateCount}`,
        htmlUrl: `https://github.com/acme/app/pull/${500 + prCreateCount}`,
        branch: 'patchversion/pkg-2.0.0',
        commitSha: 'commit_sha_pg',
        title: 't',
        body: 'b',
        state: 'open' as const,
        isDraft: true,
        isSimulation: false,
      };
    });
    return { github, getPrCreateCount: () => prCreateCount };
  }

  async function seedFindingAndApprovedPatch(
    store: PostgresStore,
    tId: string,
    rId: string,
    uId: string,
    fId: string,
    pkgName: string,
  ) {
    await store.saveFinding(tId, rId, {
      id: fId,
      packageName: pkgName,
      fromVersion: '1.0.0',
      toVersion: '2.0.0',
      isBreaking: true,
      changeRecord: {
        id: `chg_${fId}`,
        packageName: pkgName,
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
        changeId: `chg_${fId}`,
        repoId: rId,
        affectedCallSites: [],
        unaffectedCallSites: [],
        coveragePercent: 100,
        analyzedAt: new Date().toISOString(),
      },
      status: 'validated',
    });
    const diff = createTwoFilesPatch('a/index.js', 'b/index.js', 'old\n', `new_${fId}\n`);
    const patch = await store.savePatch(tId, fId, diff);
    await store.saveValidation(tId, patch.id, {
      status: 'passed',
      proof: {
        id: `proof_${patch.id}`,
        changeId: `chg_${fId}`,
        repoId: rId,
        baselineResult: { passed: 1, failed: 0, total: 1, output: 'PASS', exitCode: 0 },
        redResult: { passed: 0, failed: 1, total: 1, output: 'FAIL', exitCode: 1 },
        greenResult: { passed: 1, failed: 0, total: 1, output: 'PASS', exitCode: 0 },
        fixDiff: diff,
        fixedFiles: ['index.js'],
        coverageVerified: 1,
        coverageTotal: 1,
        unverifiable: [],
        producedAt: new Date().toISOString(),
        sandboxType: 'local-process',
        durationMs: 50,
      },
      executionLogs: 'ok',
      durationMs: 50,
    });
    const approval = await store.approvePatch(tId, patch.id, uId, patch.diffHash);
    return { patch, approval };
  }

  beforeAll(async () => {
    if (!connectionString) return;

    const parsed = new URL(connectionString.replace(/^postgres:\/\//i, 'postgresql://'));
    expect(['127.0.0.1', 'localhost', '::1']).toContain(parsed.hostname);
    expect(parsed.port || '5432').toBe('5432');
    expect(decodeURIComponent(parsed.pathname.replace(/^\//, ''))).toBe('patchbay_test');

    testSchema = `patchbay_b4a_${crypto.randomBytes(4).toString('hex')}`;

    poolAdmin = new Pool({ connectionString, max: 4 });
    poolA = new Pool({ connectionString, max: 4 });
    poolB = new Pool({ connectionString, max: 4 });

    for (const p of [poolAdmin, poolA, poolB]) {
      p.on('connect', (client) => {
        client.query(`SET search_path TO ${testSchema}, public;`);
      });
    }

    const client = await poolAdmin.connect();
    try {
      await client.query(`CREATE SCHEMA ${testSchema};`);
      await client.query(`SET search_path TO ${testSchema}, public;`);
    } finally {
      client.release();
    }

    storeAdmin = new PostgresStore({ pool: poolAdmin, schema: testSchema });
    storeA = new PostgresStore({ pool: poolA, schema: testSchema });
    storeB = new PostgresStore({ pool: poolB, schema: testSchema });
    await storeAdmin.runMigrations();
  });

  afterAll(async () => {
    if (!poolAdmin || !testSchema) return;
    try {
      const client = await poolAdmin.connect();
      try {
        await client.query(`DROP SCHEMA IF EXISTS ${testSchema} CASCADE;`);
      } finally {
        client.release();
      }
    } finally {
      await Promise.all([poolAdmin.end(), poolA.end(), poolB.end()]);
    }
  });

  beforeEach(async () => {
    await storeAdmin.createTenant('B4A PG Tenant', tenantId);
    await storeAdmin.updateTenantPlan(tenantId, 'developer');
    await storeAdmin.createUser(tenantId, 'b4a@example.com', 'owner', 'b4a', undefined, userId);
    const inst = await storeAdmin.saveInstallation(tenantId, 7401, 'acme');
    await storeAdmin.saveRepository(tenantId, inst.id, {
      id: repoId,
      githubRepoId: 74010,
      fullName: 'acme/app',
      owner: 'acme',
      name: 'app',
      defaultBranch: 'main',
      isPrivate: false,
      isDemo: true,
    });

    await storeAdmin.createTenant('B4A Foreign Tenant', foreignTenantId);
    await storeAdmin.updateTenantPlan(foreignTenantId, 'developer');
    await storeAdmin.createUser(
      foreignTenantId,
      'foreign@example.com',
      'owner',
      'foreign',
      undefined,
      'usr_b4a_foreign',
    );
    const fInst = await storeAdmin.saveInstallation(foreignTenantId, 7402, 'foreign-org');
    await storeAdmin.saveRepository(foreignTenantId, fInst.id, {
      id: 'repo_b4a_foreign',
      githubRepoId: 74020,
      fullName: 'foreign-org/app',
      owner: 'foreign-org',
      name: 'app',
      defaultBranch: 'main',
      isPrivate: false,
      isDemo: true,
    });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await withAdmin(async (client) => {
      for (const t of [tenantId, foreignTenantId]) {
        await client.query('DELETE FROM pr_quota_reservations WHERE tenant_id = $1', [t]);
        await client.query('DELETE FROM delivery_operations WHERE tenant_id = $1', [t]);
        await client.query('DELETE FROM delivery_claims WHERE tenant_id = $1', [t]);
        await client.query('DELETE FROM pull_requests WHERE tenant_id = $1', [t]);
        await client.query('DELETE FROM approvals WHERE tenant_id = $1', [t]);
        await client.query('DELETE FROM validations WHERE tenant_id = $1', [t]);
        await client.query('DELETE FROM patches WHERE tenant_id = $1', [t]);
        await client.query('DELETE FROM findings WHERE tenant_id = $1', [t]);
        await client.query('DELETE FROM repositories WHERE tenant_id = $1', [t]);
        await client.query('DELETE FROM installations WHERE tenant_id = $1', [t]);
        await client.query('DELETE FROM users WHERE tenant_id = $1', [t]);
        await client.query('DELETE FROM tenants WHERE id = $1', [t]);
      }
    });
  });

  test('PG-1: independent Pool connections serialize concurrent claims under developer quota (limit=1)', async () => {
    // Prove poolA and poolB are genuinely distinct PostgreSQL backend connections.
    const cA = await poolA.connect();
    const cB = await poolB.connect();
    try {
      const pidA = (await cA.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      const pidB = (await cB.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      expect(pidA).not.toBe(pidB);
    } finally {
      cA.release();
      cB.release();
    }

    const { patch: patchA } = await seedFindingAndApprovedPatch(
      storeAdmin,
      tenantId,
      repoId,
      userId,
      'f_pg1_a',
      'pkg-1a',
    );
    const { patch: patchB } = await seedFindingAndApprovedPatch(
      storeAdmin,
      tenantId,
      repoId,
      userId,
      'f_pg1_b',
      'pkg-1b',
    );

    const settled = await Promise.allSettled([
      storeA.claimDelivery(tenantId, patchA.id, 'worker-a', 180),
      storeB.claimDelivery(tenantId, patchB.id, 'worker-b', 180),
    ]);

    const winners = settled.filter((r) => r.status === 'fulfilled' && r.value === true);
    const quotaRejects = settled.filter(
      (r) => r.status === 'rejected' && r.reason instanceof QuotaExceededError,
    );
    expect(winners).toHaveLength(1);
    expect(quotaRejects).toHaveLength(1);
  });

  test('PG-2: concurrent PR completion on independent connection after claim does not reject valid same-month reservation', async () => {
    const { patch: patchA } = await seedFindingAndApprovedPatch(
      storeAdmin,
      tenantId,
      repoId,
      userId,
      'f_pg2_a',
      'pkg-2a',
    );
    const { patch: patchB, approval: approvalB } = await seedFindingAndApprovedPatch(
      storeAdmin,
      tenantId,
      repoId,
      userId,
      'f_pg2_b',
      'pkg-2b',
    );

    const { github, getPrCreateCount } = makeMockGithub();
    const orchA = new WorkflowOrchestrator(storeA, github, undefined, { workerId: 'worker-a' });

    // Immediately after Worker A's claimDelivery succeeds on poolA, Worker B persists a legitimate PR on poolB
    // bringing persisted Month M count to 1 === limit (1) BEFORE Worker A runs post-claim verification!
    const origClaimA = storeA.claimDelivery.bind(storeA);
    jest.spyOn(storeA, 'claimDelivery').mockImplementationOnce(async (tId, pId, wId, ttl) => {
      const ok = await origClaimA(tId, pId, wId, ttl);
      if (ok) {
        await storeB.savePullRequest(tenantId, {
          repositoryId: repoId,
          findingId: 'f_pg2_b',
          patchId: patchB.id,
          approvalId: approvalB.id,
          githubPrNumber: 801,
          githubPrUrl: 'https://github.com/acme/app/pull/801',
          branchName: 'patchversion/pkg-2b-2.0.0',
          commitSha: 'sha_pg2_b',
          isDraft: true,
          isSimulation: false,
        });
      }
      return ok;
    });

    const prA = await orchA.deliverPullRequest(tenantId, patchA.id, userId);
    expect(prA.patchId).toBe(patchA.id);
    expect(getPrCreateCount()).toBe(1);

    const statusA = await withAdmin(async (c) => {
      const r = await c.query<{ status: string }>(
        `SELECT status FROM pr_quota_reservations WHERE tenant_id = $1 AND patch_id = $2`,
        [tenantId, patchA.id],
      );
      return r.rows[0]?.status;
    });
    expect(statusA).toBe('committed');
  });

  test('PG-3: prior-month reservation reuse succeeds when Month M is full & retains M-1 attribution', async () => {
    const { patch: patchA } = await seedFindingAndApprovedPatch(
      storeAdmin,
      tenantId,
      repoId,
      userId,
      'f_pg3_a',
      'pkg-3a',
    );
    const { patch: patchB, approval: approvalB } = await seedFindingAndApprovedPatch(
      storeAdmin,
      tenantId,
      repoId,
      userId,
      'f_pg3_b',
      'pkg-3b',
    );

    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO pr_quota_reservations
           (id, tenant_id, patch_id, period_start, status, worker_id, created_at, expires_at)
         VALUES ($1, $2, $3, $4::timestamptz, 'reserved', 'worker-prev', $4::timestamptz, NOW() - INTERVAL '1 hour')`,
        ['qres_pg3_prev', tenantId, patchA.id, prevMonthIso],
      );
    });
    await storeAdmin.ensureDeliveryOperation({
      tenantId,
      patchId: patchA.id,
      branchName: 'patchversion/pkg-3a-2.0.0',
      reservationId: 'qres_pg3_prev',
      periodStart: prevMonthIso,
    });
    await storeAdmin.acquireDeliveryOperationLease({
      tenantId,
      patchId: patchA.id,
      workerId: 'worker-prev',
      leaseSeconds: 60,
    });
    await storeAdmin.transitionDeliveryOperation({
      tenantId,
      patchId: patchA.id,
      workerId: 'worker-prev',
      fromStatus: 'claimed',
      toStatus: 'remote_branch_ensured',
    });
    await storeAdmin.transitionDeliveryOperation({
      tenantId,
      patchId: patchA.id,
      workerId: 'worker-prev',
      fromStatus: 'remote_branch_ensured',
      toStatus: 'remote_pr_opened',
      githubPrNumber: 333,
      githubPrUrl: 'https://github.com/acme/app/pull/333',
      commitSha: 'sha_pg3_prev',
    });
    await withAdmin(async (c) => {
      await c.query(
        `UPDATE delivery_operations SET lease_expires_at = NOW() - INTERVAL '1 minute'
         WHERE tenant_id = $1 AND patch_id = $2`,
        [tenantId, patchA.id],
      );
    });

    // Month M is already 1/1 full via patchB.
    await storeB.savePullRequest(tenantId, {
      repositoryId: repoId,
      findingId: 'f_pg3_b',
      patchId: patchB.id,
      approvalId: approvalB.id,
      githubPrNumber: 334,
      githubPrUrl: 'https://github.com/acme/app/pull/334',
      branchName: 'patchversion/pkg-3b-2.0.0',
      commitSha: 'sha_pg3_b',
      isDraft: true,
      isSimulation: false,
    });

    const { github, getPrCreateCount } = makeMockGithub();
    const orchA = new WorkflowOrchestrator(storeA, github, undefined, { workerId: 'worker-a' });
    const prA = await orchA.deliverPullRequest(tenantId, patchA.id, userId);
    expect(prA.patchId).toBe(patchA.id);
    expect(prA.githubPrNumber).toBe(333);
    expect(getPrCreateCount()).toBe(0);

    const rowsA = await withAdmin(async (c) => {
      const r = await c.query<{ id: string; period_start: Date; status: string }>(
        `SELECT id, period_start, status FROM pr_quota_reservations
         WHERE tenant_id = $1 AND patch_id = $2`,
        [tenantId, patchA.id],
      );
      return r.rows;
    });
    expect(rowsA).toHaveLength(1);
    expect(rowsA[0].id).toBe('qres_pg3_prev');
    expect(rowsA[0].status).toBe('committed');
    expect(rowsA[0].period_start.toISOString()).toBe(prevMonthIso);

    expect(await storeAdmin.getMonthlyPullRequestCount(tenantId, prevMonth)).toBe(1);
    expect(await storeAdmin.getMonthlyPullRequestCount(tenantId, currentMonth)).toBe(1);
    expect((await storeAdmin.getMonthlyQuotaUsage(tenantId, prevMonth)).used).toBe(1);
    expect((await storeAdmin.getMonthlyQuotaUsage(tenantId, currentMonth)).used).toBe(1);
  });

  test('PG-4: released prior-month reservation enforces Month M quota and atomically rebinds when available', async () => {
    const { patch: patchA } = await seedFindingAndApprovedPatch(
      storeAdmin,
      tenantId,
      repoId,
      userId,
      'f_pg4_a',
      'pkg-4a',
    );
    const { patch: patchB, approval: approvalB } = await seedFindingAndApprovedPatch(
      storeAdmin,
      tenantId,
      repoId,
      userId,
      'f_pg4_b',
      'pkg-4b',
    );

    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO pr_quota_reservations
           (id, tenant_id, patch_id, period_start, status, worker_id, created_at, expires_at)
         VALUES ($1, $2, $3, $4::timestamptz, 'released', 'worker-prev', $4::timestamptz, $4::timestamptz)`,
        ['qres_pg4_rel', tenantId, patchA.id, prevMonthIso],
      );
    });
    await storeAdmin.ensureDeliveryOperation({
      tenantId,
      patchId: patchA.id,
      branchName: 'patchversion/pkg-4a-2.0.0',
      reservationId: 'qres_pg4_rel',
      periodStart: prevMonthIso,
    });

    // Month M full -> rejected!
    await storeB.savePullRequest(tenantId, {
      repositoryId: repoId,
      findingId: 'f_pg4_b',
      patchId: patchB.id,
      approvalId: approvalB.id,
      githubPrNumber: 401,
      githubPrUrl: 'https://github.com/acme/app/pull/401',
      branchName: 'patchversion/pkg-4b-2.0.0',
      commitSha: 'sha_pg4_b',
      isDraft: true,
      isSimulation: false,
    });
    await expect(storeA.claimDelivery(tenantId, patchA.id, 'worker-a', 180)).rejects.toBeInstanceOf(
      QuotaExceededError,
    );

    // Free Month M quota -> claimDelivery secures Month M reservation & atomically rebinds op!
    await withAdmin(async (c) => {
      await c.query(`DELETE FROM pull_requests WHERE tenant_id = $1 AND patch_id = $2`, [
        tenantId,
        patchB.id,
      ]);
    });
    const { github } = makeMockGithub();
    const orchA = new WorkflowOrchestrator(storeA, github, undefined, { workerId: 'worker-a' });
    const prA = await orchA.deliverPullRequest(tenantId, patchA.id, userId);
    expect(prA.patchId).toBe(patchA.id);

    const opAfter = await storeAdmin.getDeliveryOperation(tenantId, patchA.id);
    expect(opAfter?.periodStart).toBe(currentMonthIso);
    expect(opAfter?.reservationId).not.toBe('qres_pg4_rel');
    expect(await storeAdmin.getMonthlyPullRequestCount(tenantId, currentMonth)).toBe(1);
    expect(await storeAdmin.getMonthlyPullRequestCount(tenantId, prevMonth)).toBe(0);
  });

  test('PG-5: foreign-tenant, foreign-patch, released-after-claim, and orphaned committed reservations fail closed', async () => {
    const { patch: patchA } = await seedFindingAndApprovedPatch(
      storeAdmin,
      tenantId,
      repoId,
      userId,
      'f_pg5_a',
      'pkg-5a',
    );
    const { patch: patchB } = await seedFindingAndApprovedPatch(
      storeAdmin,
      tenantId,
      repoId,
      userId,
      'f_pg5_b',
      'pkg-5b',
    );
    const { patch: patchFor } = await seedFindingAndApprovedPatch(
      storeAdmin,
      foreignTenantId,
      'repo_b4a_foreign',
      'usr_b4a_foreign',
      'f_pg5_for',
      'pkg-5f',
    );

    // Foreign tenant reservation
    expect(await storeB.claimDelivery(foreignTenantId, patchFor.id, 'worker-for', 180)).toBe(true);
    const foreignResId = await withAdmin(async (c) => {
      const r = await c.query<{ id: string }>(
        `SELECT id FROM pr_quota_reservations WHERE tenant_id = $1 AND patch_id = $2`,
        [foreignTenantId, patchFor.id],
      );
      return r.rows[0].id;
    });
    await storeAdmin.ensureDeliveryOperation({
      tenantId,
      patchId: patchA.id,
      branchName: 'patchversion/pkg-5a-2.0.0',
      reservationId: foreignResId,
      periodStart: currentMonthIso,
    });
    await expect(storeA.claimDelivery(tenantId, patchA.id, 'worker-a', 180)).rejects.toMatchObject({
      name: 'DeliveryReservationInvariantError',
      reason: 'tenant_mismatch',
    });
    const foreignStatus = await withAdmin(async (c) => {
      const r = await c.query<{ status: string }>(
        `SELECT status FROM pr_quota_reservations WHERE id = $1`,
        [foreignResId],
      );
      return r.rows[0].status;
    });
    expect(foreignStatus).toBe('reserved');

    // Foreign patch reservation
    expect(await storeB.claimDelivery(tenantId, patchB.id, 'worker-b', 180)).toBe(true);
    const patchBResId = await withAdmin(async (c) => {
      const r = await c.query<{ id: string }>(
        `SELECT id FROM pr_quota_reservations WHERE tenant_id = $1 AND patch_id = $2`,
        [tenantId, patchB.id],
      );
      return r.rows[0].id;
    });
    await withAdmin(async (c) => {
      await c.query(
        `UPDATE delivery_operations SET reservation_id = $1 WHERE tenant_id = $2 AND patch_id = $3`,
        [patchBResId, tenantId, patchA.id],
      );
    });
    await expect(storeA.claimDelivery(tenantId, patchA.id, 'worker-a', 180)).rejects.toMatchObject({
      name: 'DeliveryReservationInvariantError',
      reason: 'patch_mismatch',
    });
    await storeB.releaseDeliveryClaim(tenantId, patchB.id, 'released', 'worker-b');

    // Orphaned committed reservation without PR
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO pr_quota_reservations
           (id, tenant_id, patch_id, period_start, status, worker_id, created_at, expires_at, committed_at)
         VALUES ('qres_pg5_orphan', $1, $2, $3::timestamptz, 'committed', 'w-old', NOW(), NOW(), NOW())`,
        [tenantId, patchA.id, currentMonthIso],
      );
      await c.query(
        `UPDATE delivery_operations SET reservation_id = 'qres_pg5_orphan' WHERE tenant_id = $1 AND patch_id = $2`,
        [tenantId, patchA.id],
      );
    });
    await expect(storeA.claimDelivery(tenantId, patchA.id, 'worker-a', 180)).rejects.toMatchObject({
      name: 'DeliveryReservationInvariantError',
      reason: 'operation_ownership_mismatch',
    });

    // Released reservation AFTER claimDelivery returns true -> post-claim fails closed & frees claim!
    await withAdmin(async (c) => {
      await c.query(`DELETE FROM delivery_operations WHERE tenant_id = $1 AND patch_id = $2`, [
        tenantId,
        patchA.id,
      ]);
      await c.query(`DELETE FROM pr_quota_reservations WHERE tenant_id = $1 AND patch_id = $2`, [
        tenantId,
        patchA.id,
      ]);
    });
    const { github, getPrCreateCount } = makeMockGithub();
    const orchA = new WorkflowOrchestrator(storeA, github, undefined, { workerId: 'worker-a' });
    const origClaim = storeA.claimDelivery.bind(storeA);
    jest.spyOn(storeA, 'claimDelivery').mockImplementationOnce(async (tId, pId, wId, ttl) => {
      const ok = await origClaim(tId, pId, wId, ttl);
      if (ok) {
        await withAdmin(async (c) => {
          await c.query(
            `UPDATE pr_quota_reservations SET status = 'released' WHERE tenant_id = $1 AND patch_id = $2`,
            [tenantId, pId],
          );
        });
      }
      return ok;
    });
    await expect(orchA.deliverPullRequest(tenantId, patchA.id, userId)).rejects.toBeInstanceOf(
      DeliveryReservationInvariantError,
    );
    expect(getPrCreateCount()).toBe(0);
    expect((await storeAdmin.getDeliveryClaim(tenantId, patchA.id))?.status).toBe('released');
  });

  test('PG-6: prior-month unlimited vs released finite history & same-month unlimited-to-finite downgrade', async () => {
    const { patch: patchPrev } = await seedFindingAndApprovedPatch(
      storeAdmin,
      tenantId,
      repoId,
      userId,
      'f_pg6_prev',
      'pkg-6p',
    );
    const { patch: patchSame } = await seedFindingAndApprovedPatch(
      storeAdmin,
      tenantId,
      repoId,
      userId,
      'f_pg6_same',
      'pkg-6s',
    );
    const { patch: patchHist } = await seedFindingAndApprovedPatch(
      storeAdmin,
      tenantId,
      repoId,
      userId,
      'f_pg6_hist',
      'pkg-6h',
    );
    const { patch: patchFull, approval: approvalFull } = await seedFindingAndApprovedPatch(
      storeAdmin,
      tenantId,
      repoId,
      userId,
      'f_pg6_full',
      'pkg-6f',
    );

    await storeAdmin.updateTenantPlan(tenantId, 'repository');
    const opSame = await storeAdmin.ensureDeliveryOperation({
      tenantId,
      patchId: patchSame.id,
      branchName: 'patchversion/pkg-6s-2.0.0',
    });
    expect(opSame.periodStart).toBe(currentMonthIso);

    await storeAdmin.ensureDeliveryOperation({
      tenantId,
      patchId: patchPrev.id,
      branchName: 'patchversion/pkg-6p-2.0.0',
      periodStart: prevMonthIso,
    });
    await storeAdmin.ensureDeliveryOperation({
      tenantId,
      patchId: patchHist.id,
      branchName: 'patchversion/pkg-6h-2.0.0',
      periodStart: prevMonthIso,
    });
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO pr_quota_reservations
           (id, tenant_id, patch_id, period_start, status, worker_id, created_at, expires_at)
         VALUES ('qres_pg6_hist', $1, $2, $3::timestamptz, 'released', 'w-prev', $3::timestamptz, $3::timestamptz)`,
        [tenantId, patchHist.id, prevMonthIso],
      );
    });

    await storeAdmin.updateTenantPlan(tenantId, 'developer');
    await storeB.savePullRequest(tenantId, {
      repositoryId: repoId,
      findingId: 'f_pg6_full',
      patchId: patchFull.id,
      approvalId: approvalFull.id,
      githubPrNumber: 601,
      githubPrUrl: 'https://github.com/acme/app/pull/601',
      branchName: 'patchversion/pkg-6f-2.0.0',
      commitSha: 'sha_pg6_full',
      isDraft: true,
      isSimulation: false,
    });

    const { github } = makeMockGithub();
    const orchA = new WorkflowOrchestrator(storeA, github, undefined, { workerId: 'worker-a' });

    await expect(orchA.deliverPullRequest(tenantId, patchSame.id, userId)).rejects.toBeInstanceOf(
      QuotaExceededError,
    );
    await expect(orchA.deliverPullRequest(tenantId, patchHist.id, userId)).rejects.toBeInstanceOf(
      QuotaExceededError,
    );

    const prPrev = await orchA.deliverPullRequest(tenantId, patchPrev.id, userId);
    expect(prPrev.patchId).toBe(patchPrev.id);
    expect(await storeAdmin.getMonthlyPullRequestCount(tenantId, prevMonth)).toBe(1);
    expect(await storeAdmin.getMonthlyPullRequestCount(tenantId, currentMonth)).toBe(1);
  });

  test('PG-7: Option 3A terminal refusal + expired M5-retained counts in original month & sweeps stale non-retained', async () => {
    const { patch: patchUmr } = await seedFindingAndApprovedPatch(
      storeAdmin,
      tenantId,
      repoId,
      userId,
      'f_pg7_umr',
      'pkg-7u',
    );
    const { patch: patchStale } = await seedFindingAndApprovedPatch(
      storeAdmin,
      tenantId,
      repoId,
      userId,
      'f_pg7_stale',
      'pkg-7s',
    );
    const { patch: patchCur } = await seedFindingAndApprovedPatch(
      storeAdmin,
      tenantId,
      repoId,
      userId,
      'f_pg7_cur',
      'pkg-7c',
    );

    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO pr_quota_reservations
           (id, tenant_id, patch_id, period_start, status, worker_id, created_at, expires_at)
         VALUES
           ('qres_pg7_umr', $1, $2, $4::timestamptz, 'reserved', 'w1', $4::timestamptz, NOW() - INTERVAL '2 hours'),
           ('qres_pg7_stale', $1, $3, $4::timestamptz, 'reserved', 'w1', $4::timestamptz, NOW() - INTERVAL '2 hours')`,
        [tenantId, patchUmr.id, patchStale.id, prevMonthIso],
      );
    });
    await storeAdmin.ensureDeliveryOperation({
      tenantId,
      patchId: patchUmr.id,
      branchName: 'patchversion/pkg-7u-2.0.0',
      reservationId: 'qres_pg7_umr',
      periodStart: prevMonthIso,
    });
    await storeAdmin.acquireDeliveryOperationLease({
      tenantId,
      patchId: patchUmr.id,
      workerId: 'w1',
      leaseSeconds: 60,
    });
    await storeAdmin.transitionDeliveryOperation({
      tenantId,
      patchId: patchUmr.id,
      workerId: 'w1',
      fromStatus: 'claimed',
      toStatus: 'failed_needs_reconcile',
    });
    await storeAdmin.transitionDeliveryOperation({
      tenantId,
      patchId: patchUmr.id,
      workerId: 'w1',
      fromStatus: 'failed_needs_reconcile',
      toStatus: 'unresolved_manual_review',
    });

    // Option 3A: terminal op cannot be claimed!
    expect(await storeA.claimDelivery(tenantId, patchUmr.id, 'worker-a', 180)).toBe(false);
    const { github } = makeMockGithub();
    const orchA = new WorkflowOrchestrator(storeA, github, undefined, { workerId: 'worker-a' });
    await expect(orchA.deliverPullRequest(tenantId, patchUmr.id, userId)).rejects.toThrow(
      /requires manual review; refusing automatic retry/i,
    );

    expect((await storeAdmin.getMonthlyQuotaUsage(tenantId, prevMonth)).held).toBe(1);
    expect((await storeAdmin.getMonthlyQuotaUsage(tenantId, currentMonth)).held).toBe(0);

    expect(await storeB.claimDelivery(tenantId, patchCur.id, 'worker-b', 180)).toBe(true);
    const statuses = await withAdmin(async (c) => {
      const r = await c.query<{ id: string; status: string }>(
        `SELECT id, status FROM pr_quota_reservations WHERE id IN ('qres_pg7_umr', 'qres_pg7_stale')`,
      );
      return Object.fromEntries(r.rows.map((x) => [x.id, x.status]));
    });
    expect(statuses['qres_pg7_umr']).toBe('reserved');
    expect(statuses['qres_pg7_stale']).toBe('released');
  });

  test('PG-8: live multi-connection worker takeover before GitHub POST — stale worker issues 0 POSTs and leaves new worker intact', async () => {
    const { patch } = await seedFindingAndApprovedPatch(
      storeAdmin,
      tenantId,
      repoId,
      userId,
      'f_pg8',
      'pkg-8',
    );

    const { github, getPrCreateCount } = makeMockGithub();
    const orchA = new WorkflowOrchestrator(storeA, github, undefined, { workerId: 'worker-a' });
    const releaseSpyA = jest.spyOn(storeA, 'releaseDeliveryClaim');

    const origTransitionA = storeA.transitionDeliveryOperation.bind(storeA);
    jest.spyOn(storeA, 'transitionDeliveryOperation').mockImplementationOnce(async (input) => {
      const updated = await origTransitionA(input);
      // Expire worker-a's claim & op lease in PG, then Worker B takes over on independent poolB!
      await withAdmin(async (c) => {
        await c.query(
          `UPDATE delivery_claims SET expires_at = NOW() - INTERVAL '5 seconds'
           WHERE tenant_id = $1 AND patch_id = $2`,
          [tenantId, patch.id],
        );
        await c.query(
          `UPDATE delivery_operations SET lease_expires_at = NOW() - INTERVAL '5 seconds'
           WHERE tenant_id = $1 AND patch_id = $2`,
          [tenantId, patch.id],
        );
      });

      expect(await storeB.claimDelivery(tenantId, patch.id, 'worker-b', 300)).toBe(true);
      await storeB.acquireDeliveryOperationLease({
        tenantId,
        patchId: patch.id,
        workerId: 'worker-b',
        leaseSeconds: 300,
      });
      return updated;
    });

    await expect(orchA.deliverPullRequest(tenantId, patch.id, userId)).rejects.toThrow(
      /already in progress/i,
    );

    // 1. Stale worker-a issued ZERO GitHub POSTs and skipped releaseDeliveryClaim!
    expect(getPrCreateCount()).toBe(0);
    expect(releaseSpyA).not.toHaveBeenCalled();

    // 2. Even an explicit stale releaseDeliveryClaim(..., 'worker-a') from poolA is fenced off atomically!
    await storeA.releaseDeliveryClaim(tenantId, patch.id, 'released', 'worker-a');

    // 3. Worker B's claim, reservation, and operation lease remain 100% intact!
    const claimAfter = await storeAdmin.getDeliveryClaim(tenantId, patch.id);
    expect(claimAfter?.status).toBe('active');
    expect(claimAfter?.workerId).toBe('worker-b');

    const resAfter = await withAdmin(async (c) => {
      const r = await c.query<{ status: string; worker_id: string }>(
        `SELECT status, worker_id FROM pr_quota_reservations WHERE tenant_id = $1 AND patch_id = $2`,
        [tenantId, patch.id],
      );
      return r.rows[0];
    });
    expect(resAfter?.status).toBe('reserved');
    expect(resAfter?.worker_id).toBe('worker-b');

    const opAfter = await storeAdmin.getDeliveryOperation(tenantId, patch.id);
    expect(opAfter?.workerId).toBe('worker-b');
    expect(opAfter?.githubRequestPhase).toBe('committing');
  });

  test('PG-9: F1 live multi-connection stale worker after Worker B completes delivery cannot downgrade completed claim or bypass fencing', async () => {
    const pidA = (await poolA.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    const pidB = (await poolB.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    expect(pidA).not.toBe(pidB);

    // Part A: Missing/blank expectedWorkerId and foreign worker cannot release an active claim.
    const { patch: activePatch } = await seedFindingAndApprovedPatch(
      storeAdmin,
      tenantId,
      repoId,
      userId,
      'f_pg9_act',
      'pkg-9-act',
    );
    expect(await storeB.claimDelivery(tenantId, activePatch.id, 'worker-b', 300)).toBe(true);
    await storeA.releaseDeliveryClaim(tenantId, activePatch.id, 'released', 'worker-a');
    await storeA.releaseDeliveryClaim(tenantId, activePatch.id, 'released');
    await storeA.releaseDeliveryClaim(tenantId, activePatch.id, 'released', '   ');
    expect((await storeAdmin.getDeliveryClaim(tenantId, activePatch.id))?.status).toBe('active');
    expect((await storeAdmin.getDeliveryClaim(tenantId, activePatch.id))?.workerId).toBe('worker-b');
    // Actual owner releases active claim cleanly.
    await storeB.releaseDeliveryClaim(tenantId, activePatch.id, 'released', 'worker-b');
    expect((await storeAdmin.getDeliveryClaim(tenantId, activePatch.id))?.status).toBe('released');

    // Part B: Worker A stalls while Worker B takes over on poolB and completes delivery.
    const { patch } = await seedFindingAndApprovedPatch(
      storeAdmin,
      tenantId,
      repoId,
      userId,
      'f_pg9_done',
      'pkg-9-done',
    );
    const { github, getPrCreateCount } = makeMockGithub();
    const orchA = new WorkflowOrchestrator(storeA, github, undefined, { workerId: 'worker-a' });
    const orchB = new WorkflowOrchestrator(storeB, github, undefined, { workerId: 'worker-b' });

    jest.spyOn(github, 'commitPatchToBranch').mockImplementationOnce(async () => {
      // Expire worker-a's claim & op lease so worker-b takes over on independent poolB and completes!
      await withAdmin(async (c) => {
        await c.query(
          `UPDATE delivery_claims SET expires_at = NOW() - INTERVAL '5 seconds'
           WHERE tenant_id = $1 AND patch_id = $2`,
          [tenantId, patch.id],
        );
        await c.query(
          `UPDATE delivery_operations SET lease_expires_at = NOW() - INTERVAL '5 seconds'
           WHERE tenant_id = $1 AND patch_id = $2`,
          [tenantId, patch.id],
        );
      });
      const prB = await orchB.deliverPullRequest(tenantId, patch.id, userId);
      expect(prB.patchId).toBe(patch.id);
      throw new Error('stale worker-a transient error after worker-b completed');
    });

    await expect(orchA.deliverPullRequest(tenantId, patch.id, userId)).rejects.toThrow(
      /stale worker-a transient error/,
    );
    expect(getPrCreateCount()).toBe(1);

    // Direct fenced, original-worker, and missing-worker release attempts must NEVER downgrade completed claim
    // or alter the committed reservation.
    await storeA.releaseDeliveryClaim(tenantId, patch.id, 'released', 'worker-a');
    await storeB.releaseDeliveryClaim(tenantId, patch.id, 'released', 'worker-b');
    await storeA.releaseDeliveryClaim(tenantId, patch.id, 'released');
    await storeA.releaseDeliveryClaim(tenantId, patch.id, 'released', '  ');

    const claimAfter = await storeAdmin.getDeliveryClaim(tenantId, patch.id);
    expect(claimAfter?.status).toBe('completed');
    expect(claimAfter?.workerId).toBe('worker-b');

    const resAfter = await withAdmin(async (c) => {
      const r = await c.query<{ status: string; worker_id: string }>(
        `SELECT status, worker_id FROM pr_quota_reservations WHERE tenant_id = $1 AND patch_id = $2`,
        [tenantId, patch.id],
      );
      return r.rows[0];
    });
    expect(resAfter?.status).toBe('committed');
    expect(resAfter?.worker_id).toBe('worker-b');
  });

  test('PG-10A: F2 simulated UTC rollover fixture (Scenario A: current-month starts at 0 -> stays 0 -> next current-month PR succeeds)', async () => {
    // Note: Simulated rollover using a prepared pre-operation prior-month reservation fixture
    // against live PostgreSQL NOW() (not a genuine OS/DB-clock rollover).
    const { patch: patchPrior } = await seedFindingAndApprovedPatch(
      storeAdmin,
      tenantId,
      repoId,
      userId,
      'f_pg10a_prior',
      'pkg-10a-prior',
    );
    const { patch: patchCur } = await seedFindingAndApprovedPatch(
      storeAdmin,
      tenantId,
      repoId,
      userId,
      'f_pg10a_cur',
      'pkg-10a-cur',
    );

    expect((await storeAdmin.getMonthlyQuotaUsage(tenantId, prevMonth)).used).toBe(0);
    expect((await storeAdmin.getMonthlyQuotaUsage(tenantId, currentMonth)).used).toBe(0);

    // Prepared pre-operation rollover fixture: claim & prior-month reservation exist, op == null.
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO delivery_claims (id, tenant_id, patch_id, finding_id, worker_id, claimed_at, expires_at, status)
         VALUES ('claim_pg10a_prior', $1, $2, 'f_pg10a_prior', 'worker-a', NOW(), NOW() + INTERVAL '3 minutes', 'active')`,
        [tenantId, patchPrior.id],
      );
      await c.query(
        `INSERT INTO pr_quota_reservations
           (id, tenant_id, patch_id, period_start, status, worker_id, created_at, expires_at)
         VALUES ('qres_pg10a_prior', $1, $2, $3::timestamptz, 'reserved', 'worker-a', NOW() - INTERVAL '1 second', NOW() + INTERVAL '3 minutes')`,
        [tenantId, patchPrior.id, prevMonthIso],
      );
    });

    const stateBefore = await storeA.getDeliveryQuotaState(tenantId, patchPrior.id);
    expect(stateBefore.operation).toBeUndefined();
    expect(stateBefore.activeReservation?.id).toBe('qres_pg10a_prior');
    expect(stateBefore.activeReservation?.periodStart).toBe(prevMonthIso);
    expect(stateBefore.activeReservation?.isPriorMonth).toBe(true);
    expect(stateBefore.activeReservation?.isExpired).toBe(false);

    const { github } = makeMockGithub();
    const orchA = new WorkflowOrchestrator(storeA, github, undefined, { workerId: 'worker-a' });
    jest.spyOn(storeA, 'claimDelivery').mockResolvedValueOnce(true);

    const prPrior = await orchA.deliverPullRequest(tenantId, patchPrior.id, userId);
    expect(prPrior.patchId).toBe(patchPrior.id);

    // ensureDeliveryOperation linked original M-1 reservation without creating a second current-month row.
    const priorOp = await storeAdmin.getDeliveryOperation(tenantId, patchPrior.id);
    expect(priorOp?.reservationId).toBe('qres_pg10a_prior');
    expect(priorOp?.periodStart).toBe(prevMonthIso);
    const priorResCount = await withAdmin(async (c) => {
      const r = await c.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM pr_quota_reservations WHERE tenant_id = $1 AND patch_id = $2`,
        [tenantId, patchPrior.id],
      );
      return parseInt(r.rows[0].count, 10);
    });
    expect(priorResCount).toBe(1);

    expect((await storeAdmin.getMonthlyQuotaUsage(tenantId, prevMonth)).used).toBe(1);
    const curUsageAfterPrior = await storeAdmin.getMonthlyQuotaUsage(tenantId, currentMonth);
    expect(curUsageAfterPrior.used).toBe(0);
    expect(curUsageAfterPrior.held).toBe(0);
    expect(curUsageAfterPrior.remaining).toBe(1);

    // Now create one current-month PR (real claimDelivery, no spy) -> succeeds!
    const prCur = await orchA.deliverPullRequest(tenantId, patchCur.id, userId);
    expect(prCur.patchId).toBe(patchCur.id);
    expect((await storeAdmin.getMonthlyQuotaUsage(tenantId, currentMonth)).used).toBe(1);
    expect((await storeAdmin.getMonthlyQuotaUsage(tenantId, prevMonth)).used).toBe(1);
  });

  test('PG-10B: F2 simulated UTC rollover fixture (Scenario B: current-month starts at 1/1 -> stays 1 -> next current-month PR rejected)', async () => {
    // Note: Simulated rollover using a prepared pre-operation prior-month reservation fixture
    // against live PostgreSQL NOW() (not a genuine OS/DB-clock rollover).
    // Models patchPrior claiming in Month M-1 right before UTC midnight, then Month M rolling over
    // and filling to 1/1 (via independent poolB delivering patchCur1) before patchPrior reaches
    // post-claim authorization in Month M.
    const { patch: patchCur1 } = await seedFindingAndApprovedPatch(
      storeAdmin,
      tenantId,
      repoId,
      userId,
      'f_pg10b_cur1',
      'pkg-10b-cur1',
    );
    const { patch: patchPrior } = await seedFindingAndApprovedPatch(
      storeAdmin,
      tenantId,
      repoId,
      userId,
      'f_pg10b_prior',
      'pkg-10b-prior',
    );
    const { patch: patchCur2 } = await seedFindingAndApprovedPatch(
      storeAdmin,
      tenantId,
      repoId,
      userId,
      'f_pg10b_cur2',
      'pkg-10b-cur2',
    );

    const { github, getPrCreateCount } = makeMockGithub();
    const orchA = new WorkflowOrchestrator(storeA, github, undefined, { workerId: 'worker-a' });
    const orchB = new WorkflowOrchestrator(storeB, github, undefined, { workerId: 'worker-b' });

    // Inside claimDelivery spy for patchPrior: seed the prepared M-1 rollover fixture (op == null)
    // AND deliver patchCur1 on independent poolB so current-month usage is ALREADY 1/1 (limit=1)
    // when patchPrior enters post-claim authorization!
    jest.spyOn(storeA, 'claimDelivery').mockImplementationOnce(async () => {
      await withAdmin(async (c) => {
        await c.query(
          `INSERT INTO delivery_claims (id, tenant_id, patch_id, finding_id, worker_id, claimed_at, expires_at, status)
           VALUES ('claim_pg10b_prior', $1, $2, 'f_pg10b_prior', 'worker-a', NOW(), NOW() + INTERVAL '3 minutes', 'active')`,
          [tenantId, patchPrior.id],
        );
        await c.query(
          `INSERT INTO pr_quota_reservations
             (id, tenant_id, patch_id, period_start, status, worker_id, created_at, expires_at)
           VALUES ('qres_pg10b_prior', $1, $2, $3::timestamptz, 'reserved', 'worker-a', NOW() - INTERVAL '1 second', NOW() + INTERVAL '3 minutes')`,
          [tenantId, patchPrior.id, prevMonthIso],
        );
      });
      const prCur1 = await orchB.deliverPullRequest(tenantId, patchCur1.id, userId);
      expect(prCur1.patchId).toBe(patchCur1.id);
      expect((await storeAdmin.getMonthlyQuotaUsage(tenantId, currentMonth)).used).toBe(1);
      expect((await storeAdmin.getMonthlyQuotaUsage(tenantId, prevMonth)).used).toBe(0);
      return true;
    });

    // 1. patchPrior completes after rollover despite current-month usage already at 1/1.
    const prPrior = await orchA.deliverPullRequest(tenantId, patchPrior.id, userId);
    expect(prPrior.patchId).toBe(patchPrior.id);
    expect((await storeAdmin.getMonthlyQuotaUsage(tenantId, prevMonth)).used).toBe(1);
    expect((await storeAdmin.getMonthlyQuotaUsage(tenantId, currentMonth)).used).toBe(1);
    expect(getPrCreateCount()).toBe(2);

    // 2. Another current-month PR attempt must be rejected with QuotaExceededError (0 extra POSTs).
    await expect(orchA.deliverPullRequest(tenantId, patchCur2.id, userId)).rejects.toThrow(
      QuotaExceededError,
    );
    expect(getPrCreateCount()).toBe(2);
    expect((await storeAdmin.getMonthlyQuotaUsage(tenantId, currentMonth)).used).toBe(1);
  });

  test('PG-10C: F2 pre-operation negative checks — future-month, expired, foreign-worker, and foreign-tenant fail closed', async () => {
    const nextMonthIso = nextUtcMonthStart(currentMonth).toISOString();
    const { github, getPrCreateCount } = makeMockGithub();
    const orchA = new WorkflowOrchestrator(storeA, github, undefined, { workerId: 'worker-a' });

    // 1. Future-month reservation (period_start = Month M+1) is excluded by SQL and fails closed.
    const { patch: pFuture } = await seedFindingAndApprovedPatch(
      storeAdmin,
      tenantId,
      repoId,
      userId,
      'f_pg10c_fut',
      'pkg-10c-fut',
    );
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO delivery_claims (id, tenant_id, patch_id, finding_id, worker_id, claimed_at, expires_at, status)
         VALUES ('claim_pg10c_fut', $1, $2, 'f_pg10c_fut', 'worker-a', NOW(), NOW() + INTERVAL '3 minutes', 'active')`,
        [tenantId, pFuture.id],
      );
      await c.query(
        `INSERT INTO pr_quota_reservations
           (id, tenant_id, patch_id, period_start, status, worker_id, created_at, expires_at)
         VALUES ('qres_pg10c_fut', $1, $2, $3::timestamptz, 'reserved', 'worker-a', NOW(), NOW() + INTERVAL '3 minutes')`,
        [tenantId, pFuture.id, nextMonthIso],
      );
    });
    const futState = await storeA.getDeliveryQuotaState(tenantId, pFuture.id);
    expect(futState.activeReservation).toBeNull();
    jest.spyOn(storeA, 'claimDelivery').mockResolvedValueOnce(true);
    await expect(orchA.deliverPullRequest(tenantId, pFuture.id, userId)).rejects.toBeInstanceOf(
      DeliveryReservationInvariantError,
    );

    // 2. Expired prior-month reservation fails closed.
    const { patch: pExp } = await seedFindingAndApprovedPatch(
      storeAdmin,
      tenantId,
      repoId,
      userId,
      'f_pg10c_exp',
      'pkg-10c-exp',
    );
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO delivery_claims (id, tenant_id, patch_id, finding_id, worker_id, claimed_at, expires_at, status)
         VALUES ('claim_pg10c_exp', $1, $2, 'f_pg10c_exp', 'worker-a', NOW(), NOW() + INTERVAL '3 minutes', 'active')`,
        [tenantId, pExp.id],
      );
      await c.query(
        `INSERT INTO pr_quota_reservations
           (id, tenant_id, patch_id, period_start, status, worker_id, created_at, expires_at)
         VALUES ('qres_pg10c_exp', $1, $2, $3::timestamptz, 'reserved', 'worker-a', NOW() - INTERVAL '2 minutes', NOW() - INTERVAL '5 seconds')`,
        [tenantId, pExp.id, prevMonthIso],
      );
    });
    jest.spyOn(storeA, 'claimDelivery').mockResolvedValueOnce(true);
    await expect(orchA.deliverPullRequest(tenantId, pExp.id, userId)).rejects.toBeInstanceOf(
      DeliveryReservationInvariantError,
    );

    // 3. Foreign-worker prior-month reservation fails closed with skip-release (reservation preserved).
    const { patch: pFw } = await seedFindingAndApprovedPatch(
      storeAdmin,
      tenantId,
      repoId,
      userId,
      'f_pg10c_fw',
      'pkg-10c-fw',
    );
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO delivery_claims (id, tenant_id, patch_id, finding_id, worker_id, claimed_at, expires_at, status)
         VALUES ('claim_pg10c_fw', $1, $2, 'f_pg10c_fw', 'worker-a', NOW(), NOW() + INTERVAL '3 minutes', 'active')`,
        [tenantId, pFw.id],
      );
      await c.query(
        `INSERT INTO pr_quota_reservations
           (id, tenant_id, patch_id, period_start, status, worker_id, created_at, expires_at)
         VALUES ('qres_pg10c_fw', $1, $2, $3::timestamptz, 'reserved', 'worker-b', NOW(), NOW() + INTERVAL '3 minutes')`,
        [tenantId, pFw.id, prevMonthIso],
      );
    });
    jest.spyOn(storeA, 'claimDelivery').mockResolvedValueOnce(true);
    await expect(orchA.deliverPullRequest(tenantId, pFw.id, userId)).rejects.toThrow(
      /already in progress/i,
    );
    const fwResStatus = await withAdmin(async (c) => {
      const r = await c.query<{ status: string }>(
        `SELECT status FROM pr_quota_reservations WHERE id = 'qres_pg10c_fw'`,
      );
      return r.rows[0]?.status;
    });
    expect(fwResStatus).toBe('reserved');

    // 4. Foreign-tenant reservation is invisible to tenantId and fails closed.
    const { patch: pFt } = await seedFindingAndApprovedPatch(
      storeAdmin,
      tenantId,
      repoId,
      userId,
      'f_pg10c_ft',
      'pkg-10c-ft',
    );
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO delivery_claims (id, tenant_id, patch_id, finding_id, worker_id, claimed_at, expires_at, status)
         VALUES ('claim_pg10c_ft', $1, $2, 'f_pg10c_ft', 'worker-a', NOW(), NOW() + INTERVAL '3 minutes', 'active')`,
        [tenantId, pFt.id],
      );
      await c.query(
        `INSERT INTO pr_quota_reservations
           (id, tenant_id, patch_id, period_start, status, worker_id, created_at, expires_at)
         VALUES ('qres_pg10c_ft', $1, $2, $3::timestamptz, 'reserved', 'worker-a', NOW(), NOW() + INTERVAL '3 minutes')`,
        [foreignTenantId, pFt.id, prevMonthIso],
      );
    });
    jest.spyOn(storeA, 'claimDelivery').mockResolvedValueOnce(true);
    await expect(orchA.deliverPullRequest(tenantId, pFt.id, userId)).rejects.toBeInstanceOf(
      DeliveryReservationInvariantError,
    );
    expect(getPrCreateCount()).toBe(0);
  });

  test('PG-11: F3 parity — expired claim + live op lease, sibling lease, QuotaExceeded, and invariant refusal roll back cleanly', async () => {
    const { patch: patchA } = await seedFindingAndApprovedPatch(
      storeAdmin,
      tenantId,
      repoId,
      userId,
      'f_pg11_live',
      'pkg-11-live',
    );
    const patchSibling = await storeAdmin.savePatch(
      tenantId,
      'f_pg11_live',
      createTwoFilesPatch('a/index.js', 'b/index.js', 'old\n', 'new_pg11_sib\n'),
    );
    const { patch: patchOther } = await seedFindingAndApprovedPatch(
      storeAdmin,
      tenantId,
      repoId,
      userId,
      'f_pg11_other',
      'pkg-11-other',
    );

    expect(await storeA.claimDelivery(tenantId, patchA.id, 'worker-a', 180)).toBe(true);
    await storeA.ensureDeliveryOperation({
      tenantId,
      patchId: patchA.id,
      branchName: 'patchversion/pkg-11-live-2.0.0',
    });
    await storeA.acquireDeliveryOperationLease({
      tenantId,
      patchId: patchA.id,
      workerId: 'worker-a',
      leaseSeconds: 300,
    });

    // Expire claim while op lease stays live.
    await withAdmin(async (c) => {
      await c.query(
        `UPDATE delivery_claims SET expires_at = NOW() - INTERVAL '10 seconds'
         WHERE tenant_id = $1 AND patch_id = $2`,
        [tenantId, patchA.id],
      );
    });

    // Probing same patch and sibling patch must return false without mutating Worker A's claim.
    expect(await storeB.claimDelivery(tenantId, patchA.id, 'worker-b', 180)).toBe(false);
    expect(await storeB.claimDelivery(tenantId, patchSibling.id, 'worker-b', 180)).toBe(false);
    const claimA = await storeAdmin.getDeliveryClaim(tenantId, patchA.id);
    expect(claimA?.status).toBe('active');
    expect(claimA?.workerId).toBe('worker-a');

    // QuotaExceededError on another finding rolls back staged expired sweeps!
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO pr_quota_reservations
           (id, tenant_id, patch_id, period_start, status, worker_id, created_at, expires_at)
         VALUES ('qres_pg11_stale', $1, $2, $3::timestamptz, 'reserved', 'w_stale', NOW() - INTERVAL '1 hour', NOW() - INTERVAL '1 minute')`,
        [tenantId, patchOther.id, prevMonthIso],
      );
    });
    await expect(storeB.claimDelivery(tenantId, patchOther.id, 'worker-b', 180)).rejects.toThrow(
      QuotaExceededError,
    );
    const staleStatusAfterQuota = await withAdmin(async (c) => {
      const r = await c.query<{ status: string }>(
        `SELECT status FROM pr_quota_reservations WHERE id = 'qres_pg11_stale'`,
      );
      return r.rows[0]?.status;
    });
    expect(staleStatusAfterQuota).toBe('reserved');
  });

  test('PG-12: post-CAS worker takeover between beginCreatingPrPhase and github.createPullRequest blocks stale POST & preserves new worker', async () => {
    const { patch } = await seedFindingAndApprovedPatch(
      storeAdmin,
      tenantId,
      repoId,
      userId,
      'f_pg12',
      'pkg-12',
    );

    const { github, getPrCreateCount } = makeMockGithub();
    const orchA = new WorkflowOrchestrator(storeA, github, undefined, { workerId: 'worker-a' });
    const releaseSpyA = jest.spyOn(storeA, 'releaseDeliveryClaim');

    const origBeginA = storeA.beginCreatingPrPhase.bind(storeA);
    jest.spyOn(storeA, 'beginCreatingPrPhase').mockImplementationOnce(async (input) => {
      const res = await origBeginA(input);
      if (res.ok) {
        // Simulate worker-a stalling right after CAS while worker-b takes over claim, reservation, and op lease on poolB.
        await withAdmin(async (c) => {
          await c.query(
            `UPDATE delivery_claims SET expires_at = NOW() - INTERVAL '5 seconds'
             WHERE tenant_id = $1 AND patch_id = $2`,
            [tenantId, patch.id],
          );
          await c.query(
            `UPDATE delivery_operations SET lease_expires_at = NOW() - INTERVAL '5 seconds'
             WHERE tenant_id = $1 AND patch_id = $2`,
            [tenantId, patch.id],
          );
        });
        expect(await storeB.claimDelivery(tenantId, patch.id, 'worker-b', 300)).toBe(true);
        await storeB.acquireDeliveryOperationLease({
          tenantId,
          patchId: patch.id,
          workerId: 'worker-b',
          leaseSeconds: 300,
        });
      }
      return res;
    });

    await expect(orchA.deliverPullRequest(tenantId, patch.id, userId)).rejects.toThrow(
      /already in progress/i,
    );

    // Stale worker-a issued ZERO GitHub POSTs and skipped releaseDeliveryClaim!
    expect(getPrCreateCount()).toBe(0);
    expect(releaseSpyA).not.toHaveBeenCalled();

    // Worker-b's active claim, reserved quota, and op lease remain completely intact.
    const claimAfter = await storeAdmin.getDeliveryClaim(tenantId, patch.id);
    expect(claimAfter?.status).toBe('active');
    expect(claimAfter?.workerId).toBe('worker-b');
    const opAfter = await storeAdmin.getDeliveryOperation(tenantId, patch.id);
    expect(opAfter?.workerId).toBe('worker-b');
    const resAfter = await withAdmin(async (c) => {
      const r = await c.query<{ status: string; worker_id: string }>(
        `SELECT status, worker_id FROM pr_quota_reservations WHERE tenant_id = $1 AND patch_id = $2`,
        [tenantId, patch.id],
      );
      return r.rows[0];
    });
    expect(resAfter?.status).toBe('reserved');
    expect(resAfter?.worker_id).toBe('worker-b');
  });

  test('PG-13: deterministic PG lock-barrier concurrent claimDelivery vs fenced releaseDeliveryClaim (no deadlock, no foreign mutation)', async () => {
    // Helper: hold tenants FOR UPDATE on an independent admin connection until BOTH worker
    // backend PIDs appear in pg_blocking_pids, then release simultaneously to force real lock contention.
    async function runWithTenantBarrier(
      op1: () => Promise<unknown>,
      op2: () => Promise<unknown>,
    ): Promise<PromiseSettledResult<unknown>[]> {
      const barrierClient = await poolAdmin.connect();
      let barrierReleased = false;
      try {
        await barrierClient.query(`SET search_path TO ${testSchema}, public;`);
        const barrierPid = (
          await barrierClient.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
        ).rows[0].pid;
        await barrierClient.query('BEGIN');
        await barrierClient.query('SELECT id FROM tenants WHERE id = $1 FOR UPDATE', [tenantId]);

        const p1 = op1();
        const p2 = op2();

        // Poll pg_stat_activity (including transitive tuple-lock chains) until BOTH concurrent
        // operations are actively blocked behind barrierPid, then release simultaneously.
        const deadline = Date.now() + 4_000;
        let blockedCount = 0;
        while (Date.now() < deadline) {
          blockedCount = await withAdmin(async (c) => {
            const r = await c.query<{ cnt: string }>(
              `WITH RECURSIVE blocked(pid) AS (
                 SELECT pid
                 FROM pg_stat_activity
                 WHERE datname = current_database()
                   AND pid <> $1
                   AND $1 = ANY(pg_blocking_pids(pid))
                 UNION
                 SELECT a.pid
                 FROM pg_stat_activity a
                 JOIN blocked b ON b.pid = ANY(pg_blocking_pids(a.pid))
                 WHERE a.datname = current_database()
               )
               SELECT COUNT(*)::text AS cnt FROM blocked`,
              [barrierPid],
            );
            return parseInt(r.rows[0].cnt, 10);
          });
          if (blockedCount >= 2) break;
          await new Promise((r) => setTimeout(r, 15));
        }
        expect(blockedCount).toBeGreaterThanOrEqual(2);

        await barrierClient.query('COMMIT');
        barrierReleased = true;
        return await Promise.allSettled([p1, p2]);
      } finally {
        if (!barrierReleased) {
          try {
            await barrierClient.query('ROLLBACK');
          } catch {
            // ignore
          }
        }
        barrierClient.release();
      }
    }

    // Scenario A: Expired worker-a claim raced concurrently by storeB.claimDelivery('worker-b')
    // and storeA.releaseDeliveryClaim('released', 'worker-a'). Regardless of serialization order:
    // zero deadlocks (40P01), and final claim/reservation belong to worker-b!
    const { patch: patchRace } = await seedFindingAndApprovedPatch(
      storeAdmin,
      tenantId,
      repoId,
      userId,
      'f_pg13_a',
      'pkg-13-a',
    );
    expect(await storeA.claimDelivery(tenantId, patchRace.id, 'worker-a', 180)).toBe(true);
    await withAdmin(async (c) => {
      await c.query(
        `UPDATE delivery_claims SET expires_at = NOW() - INTERVAL '10 seconds'
         WHERE tenant_id = $1 AND patch_id = $2`,
        [tenantId, patchRace.id],
      );
    });

    const settledA = await runWithTenantBarrier(
      () => storeB.claimDelivery(tenantId, patchRace.id, 'worker-b', 300),
      () => storeA.releaseDeliveryClaim(tenantId, patchRace.id, 'released', 'worker-a'),
    );
    for (const r of settledA) {
      expect(r.status).toBe('fulfilled');
    }
    expect((settledA[0] as PromiseFulfilledResult<boolean>).value).toBe(true);

    const claimAfterA = await storeAdmin.getDeliveryClaim(tenantId, patchRace.id);
    expect(claimAfterA?.status).toBe('active');
    expect(claimAfterA?.workerId).toBe('worker-b');
    const resAfterA = await withAdmin(async (c) => {
      const r = await c.query<{ status: string; worker_id: string }>(
        `SELECT status, worker_id FROM pr_quota_reservations WHERE tenant_id = $1 AND patch_id = $2`,
        [tenantId, patchRace.id],
      );
      return r.rows[0];
    });
    expect(resAfterA?.status).toBe('reserved');
    expect(resAfterA?.worker_id).toBe('worker-b');

    // Scenario B: Completed worker-b claim raced concurrently by stale storeA.releaseDeliveryClaim('worker-a')
    // and storeB.releaseDeliveryClaim('released', 'worker-b') -> zero deadlocks, claim remains completed!
    await storeB.releaseDeliveryClaim(tenantId, patchRace.id, 'completed', 'worker-b');
    const settledB = await runWithTenantBarrier(
      () => storeA.releaseDeliveryClaim(tenantId, patchRace.id, 'released', 'worker-a'),
      () => storeB.releaseDeliveryClaim(tenantId, patchRace.id, 'released', 'worker-b'),
    );
    for (const r of settledB) {
      expect(r.status).toBe('fulfilled');
    }
    const claimAfterB = await storeAdmin.getDeliveryClaim(tenantId, patchRace.id);
    expect(claimAfterB?.status).toBe('completed');
    expect(claimAfterB?.workerId).toBe('worker-b');
  }, 15_000);
});
