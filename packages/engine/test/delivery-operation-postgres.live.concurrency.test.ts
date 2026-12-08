import { Pool } from 'pg';
import crypto from 'crypto';
import { createRequire } from 'module';
import { createTwoFilesPatch } from 'diff';
import { PostgresStore } from '../src/db/postgres-store';
import { QuotaExceededError } from '../src/billing/quota';
import {
  DeliveryOperationLeaseError,
  DeliveryOperationTransitionError,
  shouldRetainQuotaAgainstDeliveryOperation,
} from '../src/db/delivery-operation';
import type { DeliveryGithubRequestPhase, DeliveryReconcileStatus } from '@patchversion/shared';

const { assertDisposableLocalDatabase } = createRequire(__filename)(
  '../../../scripts/hosted-db-guard.js',
) as { assertDisposableLocalDatabase: (value: string) => string };

/**
 * Live multi-connection PostgreSQL evidence for S5.2 M5 + H2 + release lock-order remediation.
 * Uses only the disposable local patchbay_test database (never Neon / hosted).
 * Skips unless DATABASE_URL / POSTGRES_URL is the verified disposable local URL.
 */
const connectionString = assertDisposableLocalDatabase(
  process.env.DATABASE_URL || process.env.POSTGRES_URL || '',
);

const describeLive = connectionString ? describe : describe.skip;

describeLive('S5.2 delivery operations — live PostgreSQL multi-connection', () => {
  let pool: Pool;
  let testSchema: string;
  let store: PostgresStore;

  const tenantId = 'ten_s52_live';
  const userId = 'usr_s52_live';
  const repoId = 'repo_s52_live';
  const findingId = 'finding_s52_live';
  const findingIdB = 'finding_s52_live_b';
  let patchA = '';
  let patchB = '';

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

  async function seedFinding(id: string, pkg: string) {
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
  }

  async function setupAmbiguousTerminal(opts: {
    githubRequestPhase?: DeliveryGithubRequestPhase;
    githubPrNumber?: number;
    reconcileStatus?: DeliveryReconcileStatus;
  }) {
    expect(await store.claimDelivery(tenantId, patchA, 'worker-a', 180)).toBe(true);
    await store.ensureDeliveryOperation({
      tenantId,
      patchId: patchA,
      branchName: 'patchversion/pkg-live-2.0.0',
    });
    await store.acquireDeliveryOperationLease({
      tenantId,
      patchId: patchA,
      workerId: 'worker-a',
      leaseSeconds: 180,
    });
    await store.transitionDeliveryOperation({
      tenantId,
      patchId: patchA,
      workerId: 'worker-a',
      fromStatus: 'claimed',
      toStatus: 'failed_terminal',
      githubRequestPhase: opts.githubRequestPhase ?? 'none',
      githubPrNumber: opts.githubPrNumber,
      githubPrUrl: opts.githubPrNumber
        ? `https://github.com/acme/app/pull/${opts.githubPrNumber}`
        : undefined,
      reconcileStatus: opts.reconcileStatus ?? 'none',
    });
  }

  async function captureReservation() {
    return withSearchPath(async (client) => {
      const res = await client.query<{
        id: string;
        tenant_id: string;
        patch_id: string;
        status: string;
      }>(
        `SELECT id, tenant_id, patch_id, status FROM pr_quota_reservations
         WHERE tenant_id = $1 AND patch_id = $2 AND status = 'reserved'
         ORDER BY created_at DESC LIMIT 1`,
        [tenantId, patchA],
      );
      expect(res.rows[0]).toBeTruthy();
      return res.rows[0];
    });
  }

  async function expireClaimLeaseAndReservation() {
    await withSearchPath(async (client) => {
      await client.query(
        `UPDATE delivery_claims SET expires_at = NOW() - INTERVAL '1 minute', status = 'released'
         WHERE tenant_id = $1 AND patch_id = $2`,
        [tenantId, patchA],
      );
      await client.query(
        `UPDATE delivery_operations SET lease_expires_at = NOW() - INTERVAL '1 minute'
         WHERE tenant_id = $1 AND patch_id = $2`,
        [tenantId, patchA],
      );
      await client.query(
        `UPDATE pr_quota_reservations SET expires_at = NOW() - INTERVAL '1 minute'
         WHERE tenant_id = $1 AND patch_id = $2 AND status = 'reserved'`,
        [tenantId, patchA],
      );
    });
  }

  /** Trigger production period sweep without upserting patchA's reservation row. */
  async function triggerPeriodSweepViaOtherPatch(expectQuotaExceeded = false) {
    const storeB = new PostgresStore({ pool, schema: testSchema });
    if (expectQuotaExceeded) {
      // Batch 4A: expired M5-retained rows continue counting against original UTC month quota.
      await expect(
        storeB.claimDelivery(tenantId, patchB, 'worker-sweep', 180),
      ).rejects.toBeInstanceOf(QuotaExceededError);
      return;
    }
    const claimed = await storeB.claimDelivery(tenantId, patchB, 'worker-sweep', 180);
    expect(claimed).toBe(true);
  }

  async function readReservationById(id: string) {
    return withSearchPath(async (client) => {
      const res = await client.query<{
        id: string;
        tenant_id: string;
        patch_id: string;
        status: string;
      }>(
        `SELECT id, tenant_id, patch_id, status FROM pr_quota_reservations WHERE id = $1`,
        [id],
      );
      return res.rows[0] ?? null;
    });
  }

  beforeAll(async () => {
    if (!connectionString) return;

    const parsed = new URL(connectionString.replace(/^postgres:\/\//i, 'postgresql://'));
    expect(['127.0.0.1', 'localhost', '::1']).toContain(parsed.hostname);
    expect(parsed.port || '5432').toBe('5432');
    expect(decodeURIComponent(parsed.pathname.replace(/^\//, ''))).toBe('patchbay_test');

    pool = new Pool({ connectionString, max: 8 });
    const schemaSuffix = crypto.randomBytes(4).toString('hex');
    testSchema = `patchbay_s52_remediation_${schemaSuffix}`;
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
    await store.createTenant('S52 Live', tenantId);
    // Developer plan creates finite-quota reservations (required for M5 identity proof).
    // Batch 4A: expired M5-retained rows continue counting toward original UTC month quota.
    await store.updateTenantPlan(tenantId, 'developer');
    await store.createUser(tenantId, 's52live@example.com', 'owner', 's52-live', undefined, userId);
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
    await seedFinding(findingId, 'pkg-live');
    await seedFinding(findingIdB, 'pkg-live-b');
    const diffA = createTwoFilesPatch('a/index.js', 'b/index.js', 'old\n', 'a\n');
    const diffB = createTwoFilesPatch('a/index.js', 'b/index.js', 'old\n', 'b\n');
    patchA = (await store.savePatch(tenantId, findingId, diffA)).id;
    patchB = (await store.savePatch(tenantId, findingIdB, diffB)).id;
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

  test('LIVE-CLAIM: concurrent claim exclusivity across connections', async () => {
    const storeA = new PostgresStore({ pool, schema: testSchema });
    const storeB = new PostgresStore({ pool, schema: testSchema });
    const results = await Promise.all([
      storeA.claimDelivery(tenantId, patchA, 'worker-a', 180),
      storeB.claimDelivery(tenantId, patchA, 'worker-b', 180),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  test('LIVE-LEASE: concurrent lease exclusivity across connections', async () => {
    expect(await store.claimDelivery(tenantId, patchA, 'worker-a', 180)).toBe(true);
    await store.ensureDeliveryOperation({
      tenantId,
      patchId: patchA,
      branchName: 'patchversion/pkg-live-2.0.0',
    });
    const storeA = new PostgresStore({ pool, schema: testSchema });
    const storeB = new PostgresStore({ pool, schema: testSchema });
    const settled = await Promise.allSettled([
      storeA.acquireDeliveryOperationLease({
        tenantId,
        patchId: patchA,
        workerId: 'worker-a',
        leaseSeconds: 180,
      }),
      storeB.acquireDeliveryOperationLease({
        tenantId,
        patchId: patchA,
        workerId: 'worker-b',
        leaseSeconds: 180,
      }),
    ]);
    const fulfilled = settled.filter((r) => r.status === 'fulfilled');
    const rejected = settled.filter((r) => r.status === 'rejected');
    expect(fulfilled.length + rejected.length).toBe(2);
    const op = await store.getDeliveryOperation(tenantId, patchA);
    expect(op?.workerId === 'worker-a' || op?.workerId === 'worker-b').toBe(true);
    const holder = op!.workerId!;
    const other = holder === 'worker-a' ? 'worker-b' : 'worker-a';
    await expect(
      store.acquireDeliveryOperationLease({
        tenantId,
        patchId: patchA,
        workerId: other,
        leaseSeconds: 180,
      }),
    ).rejects.toThrow(/lease/i);
  });

  test.each([
    ['creating_pr', { githubRequestPhase: 'creating_pr' as const }],
    ['githubPrNumber', { githubPrNumber: 42 }],
    ['inconclusive', { reconcileStatus: 'inconclusive' as const }],
  ])(
    'LIVE-M5: failed_terminal + %s retains original reservation id after other-patch sweep',
    async (_label, opts) => {
      await setupAmbiguousTerminal(opts);
      const op = await store.getDeliveryOperation(tenantId, patchA);
      expect(shouldRetainQuotaAgainstDeliveryOperation(op)).toBe(true);

      const original = await captureReservation();
      expect(original.status).toBe('reserved');
      expect(original.tenant_id).toBe(tenantId);
      expect(original.patch_id).toBe(patchA);

      await expireClaimLeaseAndReservation();
      // Sweep via different patch — must enforce quota for expired M5-retained row and keep original id.
      await triggerPeriodSweepViaOtherPatch(true);

      const after = await readReservationById(original.id);
      expect(after).not.toBeNull();
      expect(after!.id).toBe(original.id);
      expect(after!.status).toBe('reserved');
      expect(after!.tenant_id).toBe(tenantId);
      expect(after!.patch_id).toBe(patchA);

      const opAfter = await store.getDeliveryOperation(tenantId, patchA);
      expect(opAfter?.tenantId).toBe(tenantId);
      expect(opAfter?.patchId).toBe(patchA);
      expect(shouldRetainQuotaAgainstDeliveryOperation(opAfter)).toBe(true);

      await expect(
        store.releaseQuotaForFailedTerminalOperation(tenantId, patchA),
      ).rejects.toThrow(/creating_pr|GitHub PR number|inconclusive|unproven|retention/i);
    },
  );

  test('LIVE-M5: unambiguous failed_terminal releases original reservation id', async () => {
    await setupAmbiguousTerminal({
      githubRequestPhase: 'none',
      reconcileStatus: 'none',
    });
    const op = await store.getDeliveryOperation(tenantId, patchA);
    expect(shouldRetainQuotaAgainstDeliveryOperation(op)).toBe(false);

    const original = await captureReservation();
    await expireClaimLeaseAndReservation();
    await triggerPeriodSweepViaOtherPatch();

    const after = await readReservationById(original.id);
    expect(after).not.toBeNull();
    expect(after!.id).toBe(original.id);
    expect(after!.status).toBe('released');
    expect(after!.tenant_id).toBe(tenantId);
    expect(after!.patch_id).toBe(patchA);
  });

  test('LIVE-REL: releaseQuota vs concurrent claim — no deadlock, safe release', async () => {
    await setupAmbiguousTerminal({
      githubRequestPhase: 'none',
      reconcileStatus: 'none',
    });
    const original = await captureReservation();
    await expireClaimLeaseAndReservation();

    const storeRelease = new PostgresStore({ pool, schema: testSchema });
    const storeClaim = new PostgresStore({ pool, schema: testSchema });

    const settled = await Promise.allSettled([
      storeRelease.releaseQuotaForFailedTerminalOperation(tenantId, patchA),
      storeClaim.claimDelivery(tenantId, patchB, 'worker-claim', 180),
    ]);
    // Neither path may hang; releaseQuota should succeed for unambiguous FT.
    const releaseResult = settled[0];
    expect(releaseResult.status).toBe('fulfilled');

    const after = await readReservationById(original.id);
    expect(after).not.toBeNull();
    expect(after!.id).toBe(original.id);
    expect(after!.status).toBe('released');
  });

  test('LIVE-REL: ambiguous releaseQuota vs concurrent sweep retains original id', async () => {
    await setupAmbiguousTerminal({ githubRequestPhase: 'creating_pr' });
    const original = await captureReservation();
    await expireClaimLeaseAndReservation();

    const storeRelease = new PostgresStore({ pool, schema: testSchema });
    const storeClaim = new PostgresStore({ pool, schema: testSchema });

    const settled = await Promise.allSettled([
      storeRelease.releaseQuotaForFailedTerminalOperation(tenantId, patchA),
      storeClaim.claimDelivery(tenantId, patchB, 'worker-sweep', 180),
    ]);
    expect(settled[0].status).toBe('rejected');
    if (settled[0].status === 'rejected') {
      expect(String(settled[0].reason)).toMatch(/creating_pr|unproven|retention/i);
    }
    expect(settled[1].status).toBe('rejected');
    if (settled[1].status === 'rejected') {
      expect(settled[1].reason).toBeInstanceOf(QuotaExceededError);
    }

    const after = await readReservationById(original.id);
    expect(after).not.toBeNull();
    expect(after!.id).toBe(original.id);
    expect(after!.status).toBe('reserved');
  });

  test('LIVE-REL: releaseDeliveryClaim vs concurrent lease — no deadlock, retain creating_pr', async () => {
    expect(await store.claimDelivery(tenantId, patchA, 'worker-a', 180)).toBe(true);
    await store.ensureDeliveryOperation({
      tenantId,
      patchId: patchA,
      branchName: 'patchversion/pkg-live-2.0.0',
    });
    await store.acquireDeliveryOperationLease({
      tenantId,
      patchId: patchA,
      workerId: 'worker-a',
      leaseSeconds: 180,
    });
    const intent = await store.beginCreatingPrPhase({
      tenantId,
      patchId: patchA,
      workerId: 'worker-a',
      leaseSeconds: 180,
    });
    expect(intent.ok).toBe(true);

    const original = await captureReservation();

    // Expire lease so concurrent acquire can proceed after/with release.
    await withSearchPath(async (client) => {
      await client.query(
        `UPDATE delivery_operations SET lease_expires_at = NOW() - INTERVAL '1 second'
         WHERE tenant_id = $1 AND patch_id = $2`,
        [tenantId, patchA],
      );
    });

    const storeRelease = new PostgresStore({ pool, schema: testSchema });
    const storeLease = new PostgresStore({ pool, schema: testSchema });

    const settled = await Promise.allSettled([
      storeRelease.releaseDeliveryClaim(tenantId, patchA, 'released', 'worker-a'),
      storeLease.acquireDeliveryOperationLease({
        tenantId,
        patchId: patchA,
        workerId: 'worker-b',
        leaseSeconds: 180,
      }),
    ]);
    expect(settled.every((r) => r.status === 'fulfilled' || r.status === 'rejected')).toBe(true);
    expect(settled.filter((r) => r.status === 'fulfilled').length).toBeGreaterThanOrEqual(1);

    const after = await readReservationById(original.id);
    expect(after).not.toBeNull();
    expect(after!.id).toBe(original.id);
    expect(after!.status).toBe('reserved');

    const cas = await storeLease.beginCreatingPrPhase({
      tenantId,
      patchId: patchA,
      workerId: 'worker-b',
      leaseSeconds: 180,
    });
    expect(cas.ok).toBe(false);
    if (!cas.ok) expect(cas.reason).toBe('already_creating_pr');
  });

  test('LIVE-H2: create-intent CAS — exactly one winner across connections', async () => {
    expect(await store.claimDelivery(tenantId, patchA, 'worker-a', 180)).toBe(true);
    await store.ensureDeliveryOperation({
      tenantId,
      patchId: patchA,
      branchName: 'patchversion/pkg-live-2.0.0',
    });
    await store.acquireDeliveryOperationLease({
      tenantId,
      patchId: patchA,
      workerId: 'worker-a',
      leaseSeconds: 180,
    });

    const storeA = new PostgresStore({ pool, schema: testSchema });
    const storeB = new PostgresStore({ pool, schema: testSchema });

    const [r1, r2] = await Promise.all([
      storeA.beginCreatingPrPhase({
        tenantId,
        patchId: patchA,
        workerId: 'worker-a',
        leaseSeconds: 180,
      }),
      storeB.beginCreatingPrPhase({
        tenantId,
        patchId: patchA,
        workerId: 'worker-a',
        leaseSeconds: 180,
      }),
    ]);
    const wins = [r1, r2].filter((r) => r.ok);
    const losses = [r1, r2].filter((r) => !r.ok);
    expect(wins).toHaveLength(1);
    expect(losses).toHaveLength(1);
    if (!losses[0].ok) {
      expect(losses[0].reason).toBe('already_creating_pr');
    }

    const op = await store.getDeliveryOperation(tenantId, patchA);
    expect(op?.githubRequestPhase).toBe('creating_pr');
    expect([r1, r2].filter((r) => r.ok)).toHaveLength(1);

    await withSearchPath(async (client) => {
      await client.query(
        `UPDATE delivery_operations SET lease_expires_at = NOW() - INTERVAL '1 minute'
         WHERE tenant_id = $1 AND patch_id = $2`,
        [tenantId, patchA],
      );
    });
    await storeB.acquireDeliveryOperationLease({
      tenantId,
      patchId: patchA,
      workerId: 'worker-b',
      leaseSeconds: 180,
    });
    const afterCrash = await storeB.beginCreatingPrPhase({
      tenantId,
      patchId: patchA,
      workerId: 'worker-b',
      leaseSeconds: 180,
    });
    expect(afterCrash.ok).toBe(false);
    if (!afterCrash.ok) {
      expect(afterCrash.reason).toBe('already_creating_pr');
    }
  });

  test('LIVE-H2: expired claim with live lease refuses reclaim', async () => {
    expect(await store.claimDelivery(tenantId, patchA, 'worker-a', 180)).toBe(true);
    await store.ensureDeliveryOperation({
      tenantId,
      patchId: patchA,
      branchName: 'patchversion/pkg-live-2.0.0',
    });
    await store.acquireDeliveryOperationLease({
      tenantId,
      patchId: patchA,
      workerId: 'worker-a',
      leaseSeconds: 180,
    });
    await withSearchPath(async (client) => {
      await client.query(
        `UPDATE delivery_claims SET expires_at = NOW() - INTERVAL '1 minute'
         WHERE tenant_id = $1 AND patch_id = $2`,
        [tenantId, patchA],
      );
    });
    const storeB = new PostgresStore({ pool, schema: testSchema });
    expect(await storeB.claimDelivery(tenantId, patchA, 'worker-b', 180)).toBe(false);
  });

  test.each([
    ['local_persisted' as const],
    ['failed_terminal' as const],
    ['unresolved_manual_review' as const],
  ])('LIVE-B2.2: terminal status %s clears worker_id/lease_expires_at and rejects reacquire, same-status, and stale mutations', async (terminalStatus) => {
    expect(await store.claimDelivery(tenantId, patchA, 'worker-a', 180)).toBe(true);
    await store.ensureDeliveryOperation({
      tenantId,
      patchId: patchA,
      branchName: 'patchversion/pkg-live-2.0.0',
    });
    await store.acquireDeliveryOperationLease({
      tenantId,
      patchId: patchA,
      workerId: 'worker-a',
      leaseSeconds: 180,
    });

    if (terminalStatus === 'local_persisted') {
      await store.transitionDeliveryOperation({
        tenantId,
        patchId: patchA,
        workerId: 'worker-a',
        fromStatus: 'claimed',
        toStatus: 'remote_branch_ensured',
      });
      await store.transitionDeliveryOperation({
        tenantId,
        patchId: patchA,
        workerId: 'worker-a',
        fromStatus: 'remote_branch_ensured',
        toStatus: 'remote_pr_opened',
        githubPrNumber: 55,
        githubPrUrl: 'https://github.com/acme/app/pull/55',
      });
      await store.transitionDeliveryOperation({
        tenantId,
        patchId: patchA,
        workerId: 'worker-a',
        fromStatus: 'remote_pr_opened',
        toStatus: 'local_persisted',
      });
    } else if (terminalStatus === 'failed_terminal') {
      await store.transitionDeliveryOperation({
        tenantId,
        patchId: patchA,
        workerId: 'worker-a',
        fromStatus: 'claimed',
        toStatus: 'failed_terminal',
        lastError: 'confirmed terminal',
      });
    } else {
      await store.transitionDeliveryOperation({
        tenantId,
        patchId: patchA,
        workerId: 'worker-a',
        fromStatus: 'claimed',
        toStatus: 'failed_needs_reconcile',
      });
      await store.transitionDeliveryOperation({
        tenantId,
        patchId: patchA,
        workerId: 'worker-a',
        fromStatus: 'failed_needs_reconcile',
        toStatus: 'unresolved_manual_review',
        lastError: 'manual review required',
      });
    }

    const dbRow = await withSearchPath(async (client) => {
      const r = await client.query<{
        status: string;
        worker_id: string | null;
        lease_expires_at: string | null;
        attempt_count: number;
        last_error: string | null;
      }>(
        'SELECT status, worker_id, lease_expires_at, attempt_count, last_error FROM delivery_operations WHERE tenant_id = $1 AND patch_id = $2',
        [tenantId, patchA],
      );
      return r.rows[0];
    });
    expect(dbRow.status).toBe(terminalStatus);
    expect(dbRow.worker_id).toBeNull();
    expect(dbRow.lease_expires_at).toBeNull();

    const storeStale = new PostgresStore({ pool, schema: testSchema });

    await expect(
      storeStale.acquireDeliveryOperationLease({
        tenantId,
        patchId: patchA,
        workerId: 'worker-stale',
        leaseSeconds: 180,
      }),
    ).rejects.toBeInstanceOf(DeliveryOperationTransitionError);

    for (const requireLease of [true, false]) {
      await expect(
        storeStale.transitionDeliveryOperation({
          tenantId,
          patchId: patchA,
          workerId: 'worker-stale',
          fromStatus: terminalStatus,
          toStatus: terminalStatus,
          requireLease,
          lastError: 'tampered',
          incrementAttempt: true,
        }),
      ).rejects.toBeInstanceOf(DeliveryOperationTransitionError);

      await expect(
        storeStale.transitionDeliveryOperation({
          tenantId,
          patchId: patchA,
          workerId: 'worker-stale',
          fromStatus: terminalStatus,
          toStatus: 'claimed',
          requireLease,
        }),
      ).rejects.toBeInstanceOf(DeliveryOperationTransitionError);
    }

    const afterRow = await withSearchPath(async (client) => {
      const r = await client.query<{
        status: string;
        worker_id: string | null;
        lease_expires_at: string | null;
        attempt_count: number;
        last_error: string | null;
      }>(
        'SELECT status, worker_id, lease_expires_at, attempt_count, last_error FROM delivery_operations WHERE tenant_id = $1 AND patch_id = $2',
        [tenantId, patchA],
      );
      return r.rows[0];
    });
    expect(afterRow).toEqual(dbRow);
  });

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

  test('LIVE-B2.2: concurrent terminal transition vs acquireDeliveryOperationLease across separate connections never yields a leased terminal row', async () => {
    expect(await store.claimDelivery(tenantId, patchA, 'worker-a', 180)).toBe(true);
    await store.ensureDeliveryOperation({
      tenantId,
      patchId: patchA,
      branchName: 'patchversion/pkg-live-2.0.0',
    });
    await store.acquireDeliveryOperationLease({
      tenantId,
      patchId: patchA,
      workerId: 'worker-a',
      leaseSeconds: 180,
    });

    const storeA = new PostgresStore({ pool, schema: testSchema });
    const storeB = new PostgresStore({ pool, schema: testSchema });

    const [termRes, acqRes] = await Promise.allSettled([
      storeA.transitionDeliveryOperation({
        tenantId,
        patchId: patchA,
        workerId: 'worker-a',
        fromStatus: 'claimed',
        toStatus: 'failed_terminal',
      }),
      storeB.acquireDeliveryOperationLease({
        tenantId,
        patchId: patchA,
        workerId: 'worker-b',
        leaseSeconds: 180,
      }),
    ]);

    expect(termRes.status).toBe('fulfilled');
    expect(acqRes.status).toBe('rejected');
    if (acqRes.status === 'rejected') {
      const isExpectedError =
        acqRes.reason instanceof DeliveryOperationTransitionError ||
        acqRes.reason instanceof DeliveryOperationLeaseError;
      expect(isExpectedError).toBe(true);
    }

    const finalRow = await withSearchPath(async (client) => {
      const r = await client.query<{
        status: string;
        worker_id: string | null;
        lease_expires_at: string | null;
      }>(
        'SELECT status, worker_id, lease_expires_at FROM delivery_operations WHERE tenant_id = $1 AND patch_id = $2',
        [tenantId, patchA],
      );
      return r.rows[0];
    });
    expect(finalRow.status).toBe('failed_terminal');
    expect(finalRow.worker_id).toBeNull();
    expect(finalRow.lease_expires_at).toBeNull();
  });

  test('LIVE-B2.2 Interleaving A: worker A locks and transitions to failed_terminal while worker B blocks; after A commits, B fails with DeliveryOperationTransitionError', async () => {
    expect(await store.claimDelivery(tenantId, patchA, 'worker-a', 180)).toBe(true);
    await store.ensureDeliveryOperation({
      tenantId,
      patchId: patchA,
      branchName: 'patchversion/pkg-live-2.0.0',
    });
    await store.acquireDeliveryOperationLease({
      tenantId,
      patchId: patchA,
      workerId: 'worker-a',
      leaseSeconds: 180,
    });

    const harnessA = createLockedConnectionHarness({
      pauseBeforeQuery: (sql) => sql.trim().toUpperCase() === 'COMMIT',
    });
    const harnessB = createLockedConnectionHarness();

    let bSettled = false;
    try {
      const termPromise = harnessA.store.transitionDeliveryOperation({
        tenantId,
        patchId: patchA,
        workerId: 'worker-a',
        fromStatus: 'claimed',
        toStatus: 'failed_terminal',
        lastError: 'terminal failure committed by worker-a',
      });

      const pidA = await harnessA.pidPromise;
      await harnessA.pausedPromise;

      const acqPromise = harnessB.store
        .acquireDeliveryOperationLease({
          tenantId,
          patchId: patchA,
          workerId: 'worker-b',
          leaseSeconds: 180,
        })
        .finally(() => {
          bSettled = true;
        });

      const pidB = await harnessB.pidPromise;
      expect(pidB).not.toBe(pidA);
      await waitForPgLockWait(pidB, pidA);
      expect(bSettled).toBe(false);

      harnessA.release();

      const [termRes, acqRes] = await Promise.allSettled([termPromise, acqPromise]);
      expect(termRes.status).toBe('fulfilled');
      if (termRes.status === 'fulfilled') {
        expect(termRes.value.status).toBe('failed_terminal');
        expect(termRes.value.workerId).toBeUndefined();
        expect(termRes.value.leaseExpiresAt).toBeUndefined();
      }
      expect(acqRes.status).toBe('rejected');
      if (acqRes.status === 'rejected') {
        expect(acqRes.reason).toBeInstanceOf(DeliveryOperationTransitionError);
      }
    } finally {
      harnessA.release();
    }

    const finalRow = await withSearchPath(async (client) => {
      const r = await client.query<{
        status: string;
        worker_id: string | null;
        lease_expires_at: string | null;
        last_error: string | null;
      }>(
        'SELECT status, worker_id, lease_expires_at, last_error FROM delivery_operations WHERE tenant_id = $1 AND patch_id = $2',
        [tenantId, patchA],
      );
      return r.rows[0];
    });
    expect(finalRow.status).toBe('failed_terminal');
    expect(finalRow.worker_id).toBeNull();
    expect(finalRow.lease_expires_at).toBeNull();
    expect(finalRow.last_error).toBe('terminal failure committed by worker-a');
  });

  test('LIVE-B2.2 Interleaving B: expired lease lets worker B acquire while stale worker A blocks; after B commits, A fails with DeliveryOperationLeaseError without mutating B', async () => {
    expect(await store.claimDelivery(tenantId, patchA, 'worker-a', 180)).toBe(true);
    await store.ensureDeliveryOperation({
      tenantId,
      patchId: patchA,
      branchName: 'patchversion/pkg-live-2.0.0',
    });
    await store.acquireDeliveryOperationLease({
      tenantId,
      patchId: patchA,
      workerId: 'worker-a',
      leaseSeconds: 180,
    });
    await withSearchPath(async (client) => {
      await client.query(
        `UPDATE delivery_operations
         SET lease_expires_at = NOW() - INTERVAL '1 minute'
         WHERE tenant_id = $1 AND patch_id = $2`,
        [tenantId, patchA],
      );
    });

    const harnessB = createLockedConnectionHarness({
      pauseBeforeQuery: (sql) => sql.trim().toUpperCase() === 'COMMIT',
    });
    const harnessA = createLockedConnectionHarness();

    let aSettled = false;
    let acquiredLeaseExpiresAt: string | undefined;
    try {
      const acqPromise = harnessB.store.acquireDeliveryOperationLease({
        tenantId,
        patchId: patchA,
        workerId: 'worker-b',
        leaseSeconds: 180,
      });

      const pidB = await harnessB.pidPromise;
      await harnessB.pausedPromise;

      const staleTermPromise = harnessA.store
        .transitionDeliveryOperation({
          tenantId,
          patchId: patchA,
          workerId: 'worker-a',
          fromStatus: 'claimed',
          toStatus: 'failed_terminal',
          lastError: 'stale worker A mutation must be rejected',
          incrementAttempt: true,
        })
        .finally(() => {
          aSettled = true;
        });

      const pidA = await harnessA.pidPromise;
      expect(pidA).not.toBe(pidB);
      await waitForPgLockWait(pidA, pidB);
      expect(aSettled).toBe(false);

      harnessB.release();

      const [acqRes, staleTermRes] = await Promise.allSettled([acqPromise, staleTermPromise]);
      expect(acqRes.status).toBe('fulfilled');
      if (acqRes.status === 'fulfilled') {
        expect(acqRes.value.status).toBe('claimed');
        expect(acqRes.value.workerId).toBe('worker-b');
        expect(acqRes.value.leaseExpiresAt).toBeDefined();
        acquiredLeaseExpiresAt = acqRes.value.leaseExpiresAt;
      }
      expect(staleTermRes.status).toBe('rejected');
      if (staleTermRes.status === 'rejected') {
        expect(staleTermRes.reason).toBeInstanceOf(DeliveryOperationLeaseError);
      }
    } finally {
      harnessB.release();
    }

    const finalRow = await withSearchPath(async (client) => {
      const r = await client.query<{
        status: string;
        worker_id: string | null;
        lease_expires_at: Date | null;
        last_error: string | null;
        attempt_count: number;
      }>(
        'SELECT status, worker_id, lease_expires_at, last_error, attempt_count FROM delivery_operations WHERE tenant_id = $1 AND patch_id = $2',
        [tenantId, patchA],
      );
      return r.rows[0];
    });
    expect(finalRow.status).toBe('claimed');
    expect(finalRow.worker_id).toBe('worker-b');
    expect(finalRow.lease_expires_at).not.toBeNull();
    const opViaStore = await store.getDeliveryOperation(tenantId, patchA);
    expect(opViaStore?.workerId).toBe('worker-b');
    expect(opViaStore?.leaseExpiresAt).toBe(acquiredLeaseExpiresAt);
    expect(
      Math.abs(
        new Date(finalRow.lease_expires_at!).getTime() -
          new Date(acquiredLeaseExpiresAt!).getTime(),
      ),
    ).toBeLessThan(1000);
    expect(new Date(finalRow.lease_expires_at!).getTime()).toBeGreaterThan(Date.now() + 120_000);
    expect(finalRow.last_error).toBeNull();
    expect(finalRow.attempt_count).toBe(0);
  });

  test('LIVE-B2.2: terminal operation (including legacy stale future lease) does not block sibling claimDelivery', async () => {
    const patchSibling = (
      await store.savePatch(
        tenantId,
        findingId,
        createTwoFilesPatch('a/index.js', 'b/index.js', 'old\n', 'sibling\n'),
      )
    ).id;

    expect(await store.claimDelivery(tenantId, patchA, 'worker-a', 180)).toBe(true);
    await store.ensureDeliveryOperation({
      tenantId,
      patchId: patchA,
      branchName: 'patchversion/pkg-live-2.0.0',
    });
    await store.acquireDeliveryOperationLease({
      tenantId,
      patchId: patchA,
      workerId: 'worker-a',
      leaseSeconds: 180,
    });
    await store.transitionDeliveryOperation({
      tenantId,
      patchId: patchA,
      workerId: 'worker-a',
      fromStatus: 'claimed',
      toStatus: 'failed_terminal',
    });
    await store.releaseDeliveryClaim(tenantId, patchA, 'released', 'worker-a');

    // Sibling patch on same finding claims immediately
    expect(await store.claimDelivery(tenantId, patchSibling, 'worker-b', 180)).toBe(true);
    await store.releaseDeliveryClaim(tenantId, patchSibling, 'released', 'worker-b');

    // Legacy defense-in-depth: restore a future lease_expires_at on the terminal row directly
    await withSearchPath(async (client) => {
      await client.query(
        `UPDATE delivery_operations
         SET worker_id = 'legacy-worker', lease_expires_at = NOW() + INTERVAL '10 minutes'
         WHERE tenant_id = $1 AND patch_id = $2`,
        [tenantId, patchA],
      );
    });

    expect(await store.claimDelivery(tenantId, patchSibling, 'worker-c', 180)).toBe(true);
  });

  test('LIVE-B2.3: PostgreSQL reservation TTL extension is monotonic under concurrent workers, enforces exact ownership, and handles expired/committed/released rows', async () => {
    expect(await store.claimDelivery(tenantId, patchA, 'worker-a', 600)).toBe(true);
    const op = await store.ensureDeliveryOperation({
      tenantId,
      patchId: patchA,
      branchName: 'patchversion/pkg-live-2.0.0',
    });
    expect(op.reservationId).toBeDefined();

    // Set existing reservation expiry to NOW() + 600s
    await withSearchPath(async (client) => {
      await client.query(
        `UPDATE pr_quota_reservations SET expires_at = NOW() + INTERVAL '600 seconds' WHERE id = $1`,
        [op.reservationId],
      );
    });
    const beforeMs = await withSearchPath(async (client) => {
      const r = await client.query<{ expires_at: Date }>(
        'SELECT expires_at FROM pr_quota_reservations WHERE id = $1',
        [op.reservationId],
      );
      return new Date(r.rows[0].expires_at).getTime();
    });

    // Shorter extend must never shorten existing later expiry
    await store.acquireDeliveryOperationLease({
      tenantId,
      patchId: patchA,
      workerId: 'worker-a',
      leaseSeconds: 60,
      reservationExtendSeconds: 30,
    });
    const afterShortMs = await withSearchPath(async (client) => {
      const r = await client.query<{ expires_at: Date }>(
        'SELECT expires_at FROM pr_quota_reservations WHERE id = $1',
        [op.reservationId],
      );
      return new Date(r.rows[0].expires_at).getTime();
    });
    expect(afterShortMs).toBeGreaterThanOrEqual(beforeMs);

    // Concurrent workers extending 30s vs 900s must preserve the maximum applied expiry (>= ~850s from now)
    const storeShort = new PostgresStore({ pool, schema: testSchema });
    const storeLong = new PostgresStore({ pool, schema: testSchema });
    await Promise.all([
      storeShort.acquireDeliveryOperationLease({
        tenantId,
        patchId: patchA,
        workerId: 'worker-a',
        leaseSeconds: 60,
        reservationExtendSeconds: 30,
      }),
      storeLong.acquireDeliveryOperationLease({
        tenantId,
        patchId: patchA,
        workerId: 'worker-a',
        leaseSeconds: 180,
        reservationExtendSeconds: 900,
      }),
    ]);
    const afterConcurrentMs = await withSearchPath(async (client) => {
      const r = await client.query<{ expires_at: Date }>(
        'SELECT expires_at FROM pr_quota_reservations WHERE id = $1',
        [op.reservationId],
      );
      return new Date(r.rows[0].expires_at).getTime();
    });
    expect(afterConcurrentMs).toBeGreaterThanOrEqual(Date.now() + 840_000);

    // Expired reserved row on recoverable op is extended forward
    await withSearchPath(async (client) => {
      await client.query(
        `UPDATE pr_quota_reservations SET expires_at = NOW() - INTERVAL '60 seconds' WHERE id = $1`,
        [op.reservationId],
      );
    });
    await store.acquireDeliveryOperationLease({
      tenantId,
      patchId: patchA,
      workerId: 'worker-a',
      leaseSeconds: 180,
      reservationExtendSeconds: 180,
    });
    const afterExpiredExtendMs = await withSearchPath(async (client) => {
      const r = await client.query<{ expires_at: Date }>(
        'SELECT expires_at FROM pr_quota_reservations WHERE id = $1',
        [op.reservationId],
      );
      return new Date(r.rows[0].expires_at).getTime();
    });
    expect(afterExpiredExtendMs).toBeGreaterThan(Date.now() + 120_000);

    // Ownership isolation: wrong-patch, missing, and foreign-tenant reservationIds never update another row or fall back
    const otherTenantId = 'ten_s52_live_other';
    const otherRepoId = 'repo_s52_live_other';
    const otherFindingId = 'finding_s52_live_other';
    const patchBResId = `qres_b23_other_patch_${Date.now()}`;
    const otherTenantResId = `qres_b23_other_tenant_${Date.now()}`;
    const otherPeriodResId = `qres_b23_other_period_${Date.now()}`;

    try {
      await store.createTenant('S52 Live Other', otherTenantId);
      await store.updateTenantPlan(otherTenantId, 'developer');
      const otherInst = await store.saveInstallation(otherTenantId, 43, 'other-org');
      await store.saveRepository(otherTenantId, otherInst.id, {
        id: otherRepoId,
        githubRepoId: 100,
        fullName: 'other-org/app',
        owner: 'other-org',
        name: 'app',
        defaultBranch: 'main',
        isPrivate: false,
        isDemo: true,
      });
      const otherChange = {
        id: `change_${otherFindingId}`,
        packageName: 'pkg-other',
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
      await store.saveFinding(otherTenantId, otherRepoId, {
        id: otherFindingId,
        packageName: 'pkg-other',
        fromVersion: '1.0.0',
        toVersion: '2.0.0',
        isBreaking: true,
        changeRecord: otherChange,
        impactAnalysis: {
          changeId: otherChange.id,
          repoId: otherRepoId,
          affectedCallSites: [],
          unaffectedCallSites: [],
          coveragePercent: 100,
          analyzedAt: new Date().toISOString(),
        },
        status: 'validated',
      });
      const otherPatchId = (
        await store.savePatch(
          otherTenantId,
          otherFindingId,
          createTwoFilesPatch('a/index.js', 'b/index.js', 'old\n', 'other\n'),
        )
      ).id;

      await withSearchPath(async (client) => {
        await client.query(
          `INSERT INTO pr_quota_reservations (id, tenant_id, patch_id, period_start, status, worker_id, created_at, expires_at)
           VALUES ($1, $2, $3, date_trunc('month', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC', 'reserved', 'worker-b', NOW(), NOW() + INTERVAL '20 seconds')`,
          [patchBResId, tenantId, patchB],
        );
        await client.query(
          `INSERT INTO pr_quota_reservations (id, tenant_id, patch_id, period_start, status, worker_id, created_at, expires_at)
           VALUES ($1, $2, $3, date_trunc('month', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC', 'reserved', 'worker-other', NOW(), NOW() + INTERVAL '20 seconds')`,
          [otherTenantResId, otherTenantId, otherPatchId],
        );
        await client.query(
          `INSERT INTO pr_quota_reservations (id, tenant_id, patch_id, period_start, status, worker_id, created_at, expires_at)
           VALUES ($1, $2, $3, (date_trunc('month', NOW() AT TIME ZONE 'UTC') - INTERVAL '1 month') AT TIME ZONE 'UTC', 'reserved', 'worker-prev', NOW(), NOW() + INTERVAL '20 seconds')`,
          [otherPeriodResId, tenantId, patchA],
        );
        await client.query(
          `UPDATE pr_quota_reservations SET expires_at = NOW() + INTERVAL '20 seconds' WHERE id = $1`,
          [op.reservationId],
        );
      });

      const snapshotExpiries = async () =>
        withSearchPath(async (client) => {
          const [a, b, otherTenant, otherPeriod] = await Promise.all([
            client.query<{ expires_at: Date }>('SELECT expires_at FROM pr_quota_reservations WHERE id = $1', [op.reservationId]),
            client.query<{ expires_at: Date }>('SELECT expires_at FROM pr_quota_reservations WHERE id = $1', [patchBResId]),
            client.query<{ expires_at: Date }>('SELECT expires_at FROM pr_quota_reservations WHERE id = $1', [otherTenantResId]),
            client.query<{ expires_at: Date }>('SELECT expires_at FROM pr_quota_reservations WHERE id = $1', [otherPeriodResId]),
          ]);
          return {
            aMs: new Date(a.rows[0].expires_at).getTime(),
            bMs: new Date(b.rows[0].expires_at).getTime(),
            otherTenantMs: new Date(otherTenant.rows[0].expires_at).getTime(),
            otherPeriodMs: new Date(otherPeriod.rows[0].expires_at).getTime(),
          };
        });

      const beforeMismatch = await snapshotExpiries();
      for (const mismatchedId of [patchBResId, otherTenantResId]) {
        await withSearchPath(async (client) => {
          await client.query(
            `UPDATE delivery_operations SET reservation_id = $3 WHERE tenant_id = $1 AND patch_id = $2`,
            [tenantId, patchA, mismatchedId],
          );
        });
        await store.acquireDeliveryOperationLease({
          tenantId,
          patchId: patchA,
          workerId: 'worker-a',
          leaseSeconds: 180,
          reservationExtendSeconds: 600,
        });
        const afterMismatch = await snapshotExpiries();
        expect(afterMismatch).toEqual(beforeMismatch);
      }

      // Missing reservationId: FK prevents persisting a nonexistent id on delivery_operations,
      // and passing a nonexistent id directly to extendLinkedQuotaReservationTx must never fall back.
      await expect(
        withSearchPath(async (client) => {
          await client.query(
            `UPDATE delivery_operations SET reservation_id = $3 WHERE tenant_id = $1 AND patch_id = $2`,
            [tenantId, patchA, 'qres_missing_nonexistent'],
          );
        }),
      ).rejects.toThrow(/delivery_operations_reservation_id_fkey/i);

      await withSearchPath(async (client) => {
        await (
          store as unknown as {
            extendLinkedQuotaReservationTx: (
              c: import('pg').PoolClient,
              tId: string,
              pId: string,
              extendSeconds: number,
              reservationId?: string | null,
              periodStart?: string | null,
            ) => Promise<void>;
          }
        ).extendLinkedQuotaReservationTx(
          client,
          tenantId,
          patchA,
          600,
          'qres_missing_nonexistent',
          op.periodStart,
        );
      });
      const afterMissingRes = await snapshotExpiries();
      expect(afterMissingRes).toEqual(beforeMismatch);

      // Absent reservation_id (NULL): period-scoped fallback updates only matching (tenant, patch, period) monotonically
      await withSearchPath(async (client) => {
        await client.query(
          `UPDATE delivery_operations SET reservation_id = NULL WHERE tenant_id = $1 AND patch_id = $2`,
          [tenantId, patchA],
        );
      });
      await store.acquireDeliveryOperationLease({
        tenantId,
        patchId: patchA,
        workerId: 'worker-a',
        leaseSeconds: 180,
        reservationExtendSeconds: 600,
      });
      const afterNullExtend = await snapshotExpiries();
      expect(afterNullExtend.aMs).toBeGreaterThan(beforeMismatch.aMs);
      expect(afterNullExtend.aMs).toBeGreaterThanOrEqual(Date.now() + 540_000);
      expect(afterNullExtend.bMs).toBe(beforeMismatch.bMs);
      expect(afterNullExtend.otherTenantMs).toBe(beforeMismatch.otherTenantMs);
      expect(afterNullExtend.otherPeriodMs).toBe(beforeMismatch.otherPeriodMs);

      // Shorter extend via NULL reservation_id fallback must never shorten the later expiry
      await store.acquireDeliveryOperationLease({
        tenantId,
        patchId: patchA,
        workerId: 'worker-a',
        leaseSeconds: 60,
        reservationExtendSeconds: 30,
      });
      const afterNullShort = await snapshotExpiries();
      expect(afterNullShort.aMs).toBeGreaterThanOrEqual(afterNullExtend.aMs);
      expect(afterNullShort.bMs).toBe(beforeMismatch.bMs);
      expect(afterNullShort.otherTenantMs).toBe(beforeMismatch.otherTenantMs);
      expect(afterNullShort.otherPeriodMs).toBe(beforeMismatch.otherPeriodMs);
    } finally {
      await withSearchPath(async (client) => {
        await client.query('DELETE FROM pr_quota_reservations WHERE tenant_id = $1', [otherTenantId]);
        await client.query('DELETE FROM delivery_operations WHERE tenant_id = $1', [otherTenantId]);
        await client.query('DELETE FROM delivery_claims WHERE tenant_id = $1', [otherTenantId]);
        await client.query('DELETE FROM patches WHERE tenant_id = $1', [otherTenantId]);
        await client.query('DELETE FROM findings WHERE tenant_id = $1', [otherTenantId]);
        await client.query('DELETE FROM repositories WHERE tenant_id = $1', [otherTenantId]);
        await client.query('DELETE FROM installations WHERE tenant_id = $1', [otherTenantId]);
        await client.query('DELETE FROM tenants WHERE id = $1', [otherTenantId]);
      });
    }

    // Restore exact reservation_id and verify committed & released rows are never modified
    for (const nonReservedStatus of ['committed', 'released'] as const) {
      await withSearchPath(async (client) => {
        await client.query(
          `UPDATE delivery_operations SET reservation_id = $3 WHERE tenant_id = $1 AND patch_id = $2`,
          [tenantId, patchA, op.reservationId],
        );
        await client.query(
          `UPDATE pr_quota_reservations SET status = $2, expires_at = NOW() - INTERVAL '120 seconds' WHERE id = $1`,
          [op.reservationId, nonReservedStatus],
        );
      });
      const frozenMs = await withSearchPath(async (client) => {
        const r = await client.query<{ expires_at: Date }>('SELECT expires_at FROM pr_quota_reservations WHERE id = $1', [op.reservationId]);
        return new Date(r.rows[0].expires_at).getTime();
      });
      await store.acquireDeliveryOperationLease({
        tenantId,
        patchId: patchA,
        workerId: 'worker-a',
        leaseSeconds: 180,
        reservationExtendSeconds: 600,
      });
      const afterFrozenMs = await withSearchPath(async (client) => {
        const r = await client.query<{ expires_at: Date }>('SELECT expires_at FROM pr_quota_reservations WHERE id = $1', [op.reservationId]);
        return new Date(r.rows[0].expires_at).getTime();
      });
      expect(afterFrozenMs).toBe(frozenMs);
    }
  });
});

describe('S5.2 live PostgreSQL concurrency gate', () => {
  test('documents skip when disposable local DATABASE_URL is unset', () => {
    if (!connectionString) {
      expect(connectionString).toBe('');
    } else {
      expect(connectionString.length).toBeGreaterThan(0);
    }
  });
});
