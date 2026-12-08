import crypto from 'crypto';
import { createRequire } from 'module';
import { Pool } from 'pg';
import { createTwoFilesPatch } from 'diff';
import { PostgresStore } from '../src/db/postgres-store';
import {
  JobLeaseError,
  JobTransitionError,
} from '../src/db/job-queue';
import { GitHubClient } from '../src/github/client';
import { OfflineMockTransport } from '../src/github/transport';
import { WorkflowOrchestrator } from '../src/jobs/orchestrator';

const { assertDisposableLocalDatabase } = createRequire(__filename)(
  '../../../scripts/hosted-db-guard.js',
) as { assertDisposableLocalDatabase: (value: string) => string };

/**
 * Live multi-connection PostgreSQL concurrency & parity tests for Batch 3 durable job queue.
 * Uses only the disposable local patchbay_test database via hosted-db-guard local-test.
 */
const connectionString = assertDisposableLocalDatabase(
  process.env.DATABASE_URL || process.env.POSTGRES_URL || '',
);

const describeLive = connectionString ? describe : describe.skip;

describeLive('Batch 3 durable job queue — live PostgreSQL parity & concurrency', () => {
  let pool: Pool;
  let testSchema: string;
  let store: PostgresStore;

  const tenantId = 'ten_b3_pg';
  const userId = 'usr_b3_pg';
  const repoId = 'repo_b3_pg';
  const findingId = 'finding_b3_pg';
  let patchA = '';
  let patchSibling = '';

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

  function createLockedConnectionHarness(opts?: {
    pauseBeforeQuery?: (sql: string) => boolean;
  }) {
    let resolvePid!: (pid: number) => void;
    const pidPromise = new Promise<number>((resolve) => {
      resolvePid = resolve;
    });

    let resolvePaused!: () => void;
    let rejectPaused!: (err: unknown) => void;
    const pausedPromise = new Promise<void>((resolve, reject) => {
      resolvePaused = resolve;
      rejectPaused = reject;
    });

    let resolveRelease!: () => void;
    const releasePromise = new Promise<void>((resolve) => {
      resolveRelease = resolve;
    });

    let paused = false;
    const wrappedPool = {
      on: () => wrappedPool,
      query: (...args: Parameters<Pool['query']>) => pool.query(...args),
      connect: async () => {
        const rawClient = await pool.connect();
        await rawClient.query(`SET search_path TO ${testSchema}, public;`);
        const pidRes = await rawClient.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
        resolvePid(pidRes.rows[0].pid);

        return new Proxy(rawClient, {
          get(target, prop, receiver) {
            if (prop === 'query') {
              return async (...args: unknown[]) => {
                const sql =
                  typeof args[0] === 'string'
                    ? args[0]
                    : typeof args[0] === 'object' && args[0] !== null && 'text' in args[0]
                      ? String((args[0] as { text: unknown }).text)
                      : '';
                if (!paused && opts?.pauseBeforeQuery?.(sql)) {
                  paused = true;
                  resolvePaused();
                  await releasePromise;
                }
                return (target.query as (...a: unknown[]) => Promise<unknown>)(...args);
              };
            }
            if (prop === 'release') {
              return (...args: unknown[]) => {
                if (!paused && opts?.pauseBeforeQuery) {
                  rejectPaused(new Error('Connection released before reaching barrier SQL'));
                }
                return (target.release as (...a: unknown[]) => unknown)(...args);
              };
            }
            const value = Reflect.get(target, prop, receiver);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      },
    } as unknown as Pool;

    return {
      store: new PostgresStore({ pool: wrappedPool }),
      pidPromise,
      pausedPromise,
      release: () => resolveRelease(),
    };
  }

  async function waitForPgLockWait(
    blockedPid: number,
    blockerPid: number,
    timeoutMs = 5000,
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const waiting = await withSearchPath(async (client) => {
        const res = await client.query<{ waiting: boolean }>(
          `SELECT EXISTS (
             SELECT 1
             FROM pg_locks l
             WHERE l.pid = $1
               AND NOT l.granted
               AND $2 = ANY(pg_blocking_pids($1))
           ) AS waiting`,
          [blockedPid, blockerPid],
        );
        return Boolean(res.rows[0]?.waiting);
      });
      if (waiting) return;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    throw new Error(
      `Timed out waiting for PostgreSQL lock wait (blockedPid=${blockedPid}, blockerPid=${blockerPid})`,
    );
  }

  beforeAll(async () => {
    if (!connectionString) return;

    const parsed = new URL(connectionString.replace(/^postgres:\/\//i, 'postgresql://'));
    expect(['127.0.0.1', 'localhost', '::1']).toContain(parsed.hostname);
    expect(parsed.port || '5432').toBe('5432');
    expect(decodeURIComponent(parsed.pathname.replace(/^\//, ''))).toBe('patchbay_test');

    pool = new Pool({ connectionString, max: 10 });
    const schemaSuffix = crypto.randomBytes(4).toString('hex');
    testSchema = `patchbay_b3_queue_${schemaSuffix}`;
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
    await store.createTenant('B3 PG Tenant', tenantId);
    await store.updateTenantPlan(tenantId, 'developer');
    await store.createUser(tenantId, 'b3pg@example.com', 'owner', 'b3-pg', undefined, userId);
    const inst = await store.saveInstallation(tenantId, 7701, 'acme-b3');
    await store.saveRepository(tenantId, inst.id, {
      id: repoId,
      githubRepoId: 7701,
      fullName: 'acme-b3/app',
      owner: 'acme-b3',
      name: 'app',
      defaultBranch: 'main',
      isPrivate: false,
      isDemo: true,
    });
    const change = {
      id: 'change_b3_pg',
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
    patchA = (
      await store.savePatch(
        tenantId,
        findingId,
        createTwoFilesPatch('a/index.js', 'b/index.js', 'old\n', 'a\n'),
      )
    ).id;
    patchSibling = (
      await store.savePatch(
        tenantId,
        findingId,
        createTwoFilesPatch('a/index.js', 'b/index.js', 'old\n', 'sibling\n'),
      )
    ).id;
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
      await client.query('DELETE FROM jobs WHERE tenant_id = $1', [tenantId]);
      await client.query('DELETE FROM repositories WHERE tenant_id = $1', [tenantId]);
      await client.query('DELETE FROM installations WHERE tenant_id = $1', [tenantId]);
      await client.query('DELETE FROM users WHERE tenant_id = $1', [tenantId]);
      await client.query('DELETE FROM tenants WHERE id = $1', [tenantId]);
    });
  });

  test('LIVE-B3: CRUD parity, ISO timestamps, undefined optionals, falsy JSON results, FIFO order, backoff, and terminal immutability', async () => {
    const j1 = await store.createJob(tenantId, repoId, 'scan_dependencies', { order: 1 });
    const j2 = await store.createJob(tenantId, repoId, 'scan_dependencies', { order: 2 });
    const j3 = await store.createJob(tenantId, repoId, 'scan_dependencies', { order: 3 });

    expect(typeof j1.runAfter).toBe('string');
    expect(typeof j1.createdAt).toBe('string');
    expect(typeof j1.updatedAt).toBe('string');
    expect(j1.error).toBeUndefined();
    expect(j1.result).toBeUndefined();
    expect(j1.lockedAt).toBeUndefined();
    expect(j1.lockedBy).toBeUndefined();

    const listed = await store.listJobs(tenantId, repoId);
    expect(listed.map((j) => j.id).sort()).toEqual([j1.id, j2.id, j3.id].sort());

    // Set deterministic FIFO timestamps: j2 earlier run_after; j1 & j3 tied on run_after + created_at
    await withSearchPath(async (client) => {
      await client.query(
        `UPDATE jobs SET run_after = NOW() - INTERVAL '30 seconds', created_at = NOW() - INTERVAL '30 seconds' WHERE id = $1`,
        [j2.id],
      );
      await client.query(
        `UPDATE jobs SET run_after = NOW() - INTERVAL '10 seconds', created_at = NOW() - INTERVAL '10 seconds' WHERE id IN ($1, $2)`,
        [j1.id, j3.id],
      );
    });

    const tieOrder = [j1.id, j3.id].sort((a, b) => (a < b ? -1 : 1));
    const c1 = await store.claimNextJob(tenantId, 'worker-1');
    const c2 = await store.claimNextJob(tenantId, 'worker-1');
    const c3 = await store.claimNextJob(tenantId, 'worker-1');
    expect([c1?.id, c2?.id, c3?.id]).toEqual([j2.id, tieOrder[0], tieOrder[1]]);
    expect(typeof c1?.runAfter).toBe('string');
    expect(typeof c1?.createdAt).toBe('string');
    expect(typeof c1?.lockedAt).toBe('string');
    expect(c1?.error).toBeUndefined();

    // Falsy JSON results preserved (0, false, '')
    await store.completeJob(tenantId, j2.id, 0, 'worker-1');
    await store.completeJob(tenantId, tieOrder[0], false, 'worker-1');
    await store.completeJob(tenantId, tieOrder[1], '', 'worker-1');

    expect((await store.getJob(tenantId, j2.id))?.result).toBe(0);
    expect((await store.getJob(tenantId, tieOrder[0]))?.result).toBe(false);
    expect((await store.getJob(tenantId, tieOrder[1]))?.result).toBe('');

    // Terminal completed job: worker-owned complete/fail rejected, legacy no-workerId complete is immutable no-op
    await expect(store.completeJob(tenantId, j2.id, 99, 'worker-1')).rejects.toBeInstanceOf(
      JobTransitionError,
    );
    await expect(
      store.failJob(tenantId, j2.id, 'late fail', true, 0, 'worker-1'),
    ).rejects.toBeInstanceOf(JobTransitionError);
    await store.completeJob(tenantId, j2.id, 99);
    expect((await store.getJob(tenantId, j2.id))?.result).toBe(0);

    // Unified retry backoff: default 2^1 * 1000 = 2000ms and explicit retryDelayMs = 0
    const jRetry = await store.createJob(tenantId, repoId, 'scan_dependencies', { r: 1 }, 3);
    await store.claimNextJob(tenantId, 'worker-1');
    const beforeDefault = Date.now();
    await store.failJob(tenantId, jRetry.id, 'transient-1', true, undefined, 'worker-1');
    const afterDefault = (await store.getJob(tenantId, jRetry.id))!;
    expect(afterDefault.status).toBe('queued');
    const defaultDelayMs = new Date(afterDefault.runAfter).getTime() - beforeDefault;
    expect(defaultDelayMs).toBeGreaterThanOrEqual(1200);
    expect(defaultDelayMs).toBeLessThan(10_000);

    // Explicit retryDelayMs = 0 makes job immediately claimable again
    await withSearchPath(async (client) => {
      await client.query(`UPDATE jobs SET run_after = NOW() - INTERVAL '1 second' WHERE id = $1`, [
        jRetry.id,
      ]);
    });
    expect((await store.claimNextJob(tenantId, 'worker-1'))?.id).toBe(jRetry.id);
    await store.failJob(tenantId, jRetry.id, 'transient-2', true, 0, 'worker-1');
    const immediateReclaim = await store.claimNextJob(tenantId, 'worker-2');
    expect(immediateReclaim?.id).toBe(jRetry.id);
    expect(immediateReclaim?.attempts).toBe(3);

    // Single-pass expired recovery on exhausted job marks failed and clears locked_at/locked_by
    await withSearchPath(async (client) => {
      await client.query(
        `UPDATE jobs SET locked_at = NOW() - INTERVAL '11 minutes' WHERE id = $1`,
        [jRetry.id],
      );
    });
    expect(await store.claimNextJob(tenantId, 'worker-3')).toBeNull();
    const exhaustedRow = (await store.getJob(tenantId, jRetry.id))!;
    expect(exhaustedRow.status).toBe('failed');
    expect(exhaustedRow.lockedAt).toBeUndefined();
    expect(exhaustedRow.lockedBy).toBeUndefined();
  });

  test('LIVE-B3: concurrent claimNextJob across 4 connections enforces SKIP LOCKED exclusivity (1 job and 4 jobs)', async () => {
    const singleJob = await store.createJob(tenantId, repoId, 'scan_dependencies', { single: true });
    const workers = ['w1', 'w2', 'w3', 'w4'].map(
      (workerId) => ({ workerId, s: new PostgresStore({ pool, schema: testSchema }) }),
    );
    const singleClaims = await Promise.all(
      workers.map(({ workerId, s }) => s.claimNextJob(tenantId, workerId)),
    );
    const winners = singleClaims.filter((r) => r !== null);
    expect(winners).toHaveLength(1);
    expect(winners[0]!.id).toBe(singleJob.id);
    expect(winners[0]!.attempts).toBe(1);

    // Complete singleJob then seed 4 jobs and claim concurrently across 4 connections
    await store.completeJob(tenantId, singleJob.id, { ok: true }, winners[0]!.lockedBy);

    const fourJobs = await Promise.all([
      store.createJob(tenantId, repoId, 'scan_dependencies', { n: 1 }),
      store.createJob(tenantId, repoId, 'scan_dependencies', { n: 2 }),
      store.createJob(tenantId, repoId, 'scan_dependencies', { n: 3 }),
      store.createJob(tenantId, repoId, 'scan_dependencies', { n: 4 }),
    ]);
    const multiClaims = await Promise.all(
      workers.map(({ workerId, s }) => s.claimNextJob(tenantId, workerId)),
    );
    const claimedIds = multiClaims.filter((r) => r !== null).map((r) => r!.id);
    expect(new Set(claimedIds).size).toBe(4);
    expect(claimedIds.sort()).toEqual(fourJobs.map((j) => j.id).sort());
  });

  test('LIVE-B3 Interleaving 1: expired lease reclaimed by worker-b while stale worker-a completeJob blocks; after B commits, A fails with JobLeaseError', async () => {
    const job = await store.createJob(tenantId, repoId, 'scan_dependencies', { i: 1 });
    expect((await store.claimNextJob(tenantId, 'worker-a'))?.id).toBe(job.id);
    await withSearchPath(async (client) => {
      await client.query(
        `UPDATE jobs SET locked_at = NOW() - INTERVAL '11 minutes' WHERE id = $1`,
        [job.id],
      );
    });

    const harnessB = createLockedConnectionHarness({
      pauseBeforeQuery: (sql) => sql.trim().toUpperCase() === 'COMMIT',
    });
    const harnessA = createLockedConnectionHarness();
    let aSettled = false;

    try {
      const claimPromise = harnessB.store.claimNextJob(tenantId, 'worker-b');
      const pidB = await harnessB.pidPromise;
      await harnessB.pausedPromise;

      const staleCompletePromise = harnessA.store
        .completeJob(tenantId, job.id, { stale: true }, 'worker-a')
        .finally(() => {
          aSettled = true;
        });

      const pidA = await harnessA.pidPromise;
      expect(pidA).not.toBe(pidB);
      await waitForPgLockWait(pidA, pidB);
      expect(aSettled).toBe(false);

      harnessB.release();

      const [claimRes, completeRes] = await Promise.allSettled([claimPromise, staleCompletePromise]);
      expect(claimRes.status).toBe('fulfilled');
      if (claimRes.status === 'fulfilled') {
        expect(claimRes.value?.id).toBe(job.id);
        expect(claimRes.value?.lockedBy).toBe('worker-b');
      }
      expect(completeRes.status).toBe('rejected');
      if (completeRes.status === 'rejected') {
        expect(completeRes.reason).toBeInstanceOf(JobLeaseError);
      }
    } finally {
      harnessB.release();
    }

    const dbRow = await withSearchPath(async (client) => {
      const r = await client.query<{
        status: string;
        locked_by: string | null;
        result: unknown;
      }>('SELECT status, locked_by, result FROM jobs WHERE id = $1', [job.id]);
      return r.rows[0];
    });
    expect(dbRow.status).toBe('running');
    expect(dbRow.locked_by).toBe('worker-b');
    expect(dbRow.result).toBeNull();
  });

  test('LIVE-B3 Interleaving 2: worker-b completes job while stale worker-a failJob blocks; after B commits, A fails with JobTransitionError', async () => {
    const job = await store.createJob(tenantId, repoId, 'scan_dependencies', { i: 2 });
    expect((await store.claimNextJob(tenantId, 'worker-b'))?.id).toBe(job.id);

    const harnessB = createLockedConnectionHarness({
      pauseBeforeQuery: (sql) => sql.trim().toUpperCase() === 'COMMIT',
    });
    const harnessA = createLockedConnectionHarness();
    let aSettled = false;

    try {
      const completePromise = harnessB.store.completeJob(
        tenantId,
        job.id,
        { winner: 'worker-b' },
        'worker-b',
      );
      const pidB = await harnessB.pidPromise;
      await harnessB.pausedPromise;

      const staleFailPromise = harnessA.store
        .failJob(tenantId, job.id, 'stale failure', true, 0, 'worker-a')
        .finally(() => {
          aSettled = true;
        });

      const pidA = await harnessA.pidPromise;
      expect(pidA).not.toBe(pidB);
      await waitForPgLockWait(pidA, pidB);
      expect(aSettled).toBe(false);

      harnessB.release();

      const [compRes, failRes] = await Promise.allSettled([completePromise, staleFailPromise]);
      expect(compRes.status).toBe('fulfilled');
      expect(failRes.status).toBe('rejected');
      if (failRes.status === 'rejected') {
        expect(failRes.reason).toBeInstanceOf(JobTransitionError);
      }
    } finally {
      harnessB.release();
    }

    const dbRow = await withSearchPath(async (client) => {
      const r = await client.query<{
        status: string;
        locked_by: string | null;
        result: unknown;
        error: string | null;
      }>('SELECT status, locked_by, result, error FROM jobs WHERE id = $1', [job.id]);
      return r.rows[0];
    });
    expect(dbRow.status).toBe('completed');
    expect(dbRow.locked_by).toBeNull();
    expect(dbRow.result).toEqual({ winner: 'worker-b' });
    expect(dbRow.error).toBeNull();
  });

  test('LIVE-B3 Interleaving 3: expired lease reclaimed by worker-b while stale worker-a renewJobLease blocks; after B commits, A fails with JobLeaseError', async () => {
    const job = await store.createJob(tenantId, repoId, 'scan_dependencies', { i: 3 });
    expect((await store.claimNextJob(tenantId, 'worker-a'))?.id).toBe(job.id);
    await withSearchPath(async (client) => {
      await client.query(
        `UPDATE jobs SET locked_at = NOW() - INTERVAL '11 minutes' WHERE id = $1`,
        [job.id],
      );
    });

    const harnessB = createLockedConnectionHarness({
      pauseBeforeQuery: (sql) => sql.trim().toUpperCase() === 'COMMIT',
    });
    const harnessA = createLockedConnectionHarness();
    let aSettled = false;

    try {
      const claimPromise = harnessB.store.claimNextJob(tenantId, 'worker-b');
      const pidB = await harnessB.pidPromise;
      await harnessB.pausedPromise;

      const staleRenewPromise = harnessA.store
        .renewJobLease(tenantId, job.id, 'worker-a')
        .finally(() => {
          aSettled = true;
        });

      const pidA = await harnessA.pidPromise;
      expect(pidA).not.toBe(pidB);
      await waitForPgLockWait(pidA, pidB);
      expect(aSettled).toBe(false);

      harnessB.release();

      const [claimRes, renewRes] = await Promise.allSettled([claimPromise, staleRenewPromise]);
      expect(claimRes.status).toBe('fulfilled');
      expect(renewRes.status).toBe('rejected');
      if (renewRes.status === 'rejected') {
        expect(renewRes.reason).toBeInstanceOf(JobLeaseError);
      }
    } finally {
      harnessB.release();
    }

    const after = (await store.getJob(tenantId, job.id))!;
    expect(after.status).toBe('running');
    expect(after.lockedBy).toBe('worker-b');
    expect(after.lockedAt).toBeDefined();

    // Active owner worker-b can renew cleanly
    const renewed = await store.renewJobLease(tenantId, job.id, 'worker-b');
    expect(renewed.lockedBy).toBe('worker-b');
    expect(new Date(renewed.lockedAt!).getTime()).toBeGreaterThanOrEqual(
      new Date(after.lockedAt!).getTime(),
    );
  });

  test('LIVE-B3: WorkflowOrchestrator.processNextJob on live Postgres respects Batch 1 PatchPrConflictError and Batch 2 terminal delivery-operation fencing', async () => {
    const github = new GitHubClient(
      { appId: '1', privateKey: 'x', webhookSecret: 's' },
      new OfflineMockTransport(),
    );
    jest.spyOn(github, 'isConfigured').mockReturnValue(false);
    jest.spyOn(github, 'getBranchHeadSha').mockResolvedValue('base_sha_b3_pg');
    jest.spyOn(github, 'createBranch').mockResolvedValue(undefined as never);
    jest.spyOn(github, 'commitPatchToBranch').mockResolvedValue({
      commitSha: 'commit_b3_pg',
      files: ['index.js'],
    } as never);
    jest.spyOn(github, 'findPullRequestByBranch').mockResolvedValue(null);
    jest.spyOn(github, 'findPullRequestsByBranch').mockResolvedValue({
      status: 'complete',
      candidates: [],
      pagesFetched: 1,
    });
    let createCalls = 0;
    jest.spyOn(github, 'createPullRequest').mockImplementation(async () => {
      createCalls += 1;
      return {
        number: 88,
        url: 'https://api.github.com/repos/acme-b3/app/pulls/88',
        htmlUrl: 'https://github.com/acme-b3/app/pull/88',
        branch: 'patchversion/lodash-2.0.0',
        commitSha: 'commit_b3_pg',
        title: 't',
        body: 'b',
        state: 'open' as const,
        isDraft: true,
        isSimulation: false,
      };
    });

    const orchestrator = new WorkflowOrchestrator(store, github, undefined, {
      workerId: 'worker-b3-pg',
    });

    const seedApproval = async (pId: string) => {
      const p = (await store.getPatch(tenantId, pId))!;
      await store.saveValidation(tenantId, pId, {
        status: 'passed',
        proof: {
          id: `proof_${pId}`,
          changeId: 'change_b3_pg',
          repoId,
          baselineResult: { passed: 1, failed: 0, total: 1, output: 'PASS', exitCode: 0 },
          redResult: { passed: 0, failed: 1, total: 1, output: 'FAIL', exitCode: 1 },
          greenResult: { passed: 1, failed: 0, total: 1, output: 'PASS', exitCode: 0 },
          fixDiff: p.diffContent,
          fixedFiles: ['index.js'],
          coverageVerified: 1,
          coverageTotal: 1,
          unverifiable: [],
          producedAt: new Date().toISOString(),
          sandboxType: 'local-process',
          durationMs: 25,
        },
        executionLogs: 'ok',
        durationMs: 25,
      });
      await orchestrator.approvePatch(tenantId, pId, userId, p.diffHash);
    };

    await seedApproval(patchA);
    await seedApproval(patchSibling);

    // 1. First patchA delivers cleanly via processNextJob -> completed job + local_persisted op
    const jobA = await store.createJob(tenantId, repoId, 'deliver_pr', { patchId: patchA, userId });
    await orchestrator.processNextJob(tenantId);
    expect(createCalls).toBe(1);
    const doneA = (await store.getJob(tenantId, jobA.id))!;
    expect(doneA.status).toBe('completed');
    const opA = (await store.getDeliveryOperation(tenantId, patchA))!;
    expect(opA.status).toBe('local_persisted');
    expect(opA.workerId).toBeUndefined();
    expect(opA.leaseExpiresAt).toBeUndefined();

    // 2. Sibling patch on same finding hits Batch 1 PatchPrConflictError -> job immediately failed (no retry)
    const jobSib = await store.createJob(tenantId, repoId, 'deliver_pr', {
      patchId: patchSibling,
      userId,
    });
    await orchestrator.processNextJob(tenantId);
    expect(createCalls).toBe(1);
    const failedSib = (await store.getJob(tenantId, jobSib.id))!;
    expect(failedSib.status).toBe('failed');
    expect(failedSib.attempts).toBe(1);
  });
});

describe('Batch 3 live PostgreSQL concurrency gate', () => {
  test('documents skip when disposable local DATABASE_URL is unset', () => {
    if (!connectionString) {
      expect(connectionString).toBe('');
    } else {
      expect(connectionString.length).toBeGreaterThan(0);
    }
  });
});
