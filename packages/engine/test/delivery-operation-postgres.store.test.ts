import { Pool } from 'pg';
import { PostgresStore } from '../src/db/postgres-store';
import {
  DeliveryOperationLeaseError,
  DeliveryOperationTransitionError,
  deliveryOperationIdempotencyKey,
} from '../src/db/delivery-operation';

/**
 * Mock-pool unit tests for PostgresStore delivery-operation APIs.
 * These do NOT apply migrations or connect to a real database.
 */
describe('delivery operation PostgreSQL store (mocked pool)', () => {
  test('getDeliveryOperation returns null for invalid tenant', async () => {
    const pool = { connect: jest.fn(), query: jest.fn() } as unknown as Pool;
    const store = new PostgresStore({ pool });
    await expect(store.getDeliveryOperation('', 'patch_x')).resolves.toBeNull();
    await expect(store.getDeliveryOperation('ten\0x', 'patch_x')).resolves.toBeNull();
  });

  test('acquireDeliveryOperationLease rejects held lease and rolls back', async () => {
    const queries: string[] = [];
    const client = {
      query: jest.fn(async (text: string) => {
        queries.push(text);
        if (/FROM tenants/i.test(text)) return { rows: [{ id: 'ten_1' }] };
        if (/SELECT finding_id FROM delivery_operations/i.test(text)) {
          return { rows: [{ finding_id: 'finding_1' }] };
        }
        if (/FROM findings/i.test(text)) return { rows: [{ id: 'finding_1' }] };
        if (/FROM delivery_operations.*FOR UPDATE/i.test(text) || /SELECT \* FROM delivery_operations/i.test(text)) {
          return {
            rows: [
              {
                id: 'dop_1',
                tenant_id: 'ten_1',
                finding_id: 'finding_1',
                patch_id: 'patch_a',
                repository_id: 'repo_1',
                branch_name: 'patchversion/x',
                status: 'claimed',
                worker_id: 'w1',
                lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
                attempt_count: 0,
                max_attempts: 8,
                reconcile_attempt_count: 0,
                max_reconcile_attempts: 8,
                idempotency_key: deliveryOperationIdempotencyKey('ten_1', 'patch_a'),
                reconcile_status: 'none',
                github_request_phase: 'none',
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
              },
            ],
          };
        }
        return { rows: [] };
      }),
      release: jest.fn(),
    };
    const pool = {
      connect: jest.fn(async () => client),
    } as unknown as Pool;

    const store = new PostgresStore({ pool });
    await expect(
      store.acquireDeliveryOperationLease({
        tenantId: 'ten_1',
        patchId: 'patch_a',
        workerId: 'w2',
        leaseSeconds: 120,
      }),
    ).rejects.toBeInstanceOf(DeliveryOperationLeaseError);

    expect(queries.some((q) => /^ROLLBACK/i.test(q.trim()) || q === 'ROLLBACK')).toBe(true);
  });

  test('transitionDeliveryOperation rejects invalid fromStatus before mutating', async () => {
    const client = {
      query: jest.fn(async (text: string) => {
        if (/FROM tenants/i.test(text)) return { rows: [{ id: 'ten_1' }] };
        if (/SELECT finding_id, status FROM delivery_operations/i.test(text)) {
          return { rows: [{ finding_id: 'finding_1', status: 'claimed' }] };
        }
        return { rows: [] };
      }),
      release: jest.fn(),
    };
    const pool = { connect: jest.fn(async () => client) } as unknown as Pool;
    const store = new PostgresStore({ pool });

    await expect(
      store.transitionDeliveryOperation({
        tenantId: 'ten_1',
        patchId: 'patch_a',
        workerId: 'w1',
        fromStatus: 'remote_pr_opened',
        toStatus: 'local_persisted',
      }),
    ).rejects.toBeInstanceOf(DeliveryOperationTransitionError);

    const updates = (client.query as jest.Mock).mock.calls.filter(([sql]: [string]) =>
      /UPDATE delivery_operations/i.test(sql),
    );
    expect(updates).toHaveLength(0);
  });

  test('M4: releaseQuota refuses when creating_pr without mutating reservations', async () => {
    const opRow = {
      id: 'dop_1',
      tenant_id: 'ten_1',
      finding_id: 'finding_1',
      patch_id: 'patch_a',
      repository_id: 'repo_1',
      branch_name: 'patchversion/x',
      status: 'failed_terminal',
      github_pr_number: null,
      github_request_phase: 'creating_pr',
      reconcile_status: null,
      idempotency_key: 'k',
      attempt_count: 0,
      max_attempts: 8,
      reconcile_attempt_count: 0,
      max_reconcile_attempts: 8,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    const client = {
      query: jest.fn(async (text: string) => {
        if (/^BEGIN/i.test(text) || /^COMMIT/i.test(text) || /ROLLBACK/i.test(text)) {
          return { rows: [] };
        }
        if (/FROM tenants/i.test(text) && /FOR UPDATE/i.test(text)) {
          return { rows: [{ id: 'ten_1' }] };
        }
        if (/FROM findings/i.test(text) && /FOR UPDATE/i.test(text)) {
          return { rows: [{ id: 'finding_1' }] };
        }
        if (/FROM delivery_operations/i.test(text) && /FOR UPDATE/i.test(text)) {
          return { rows: [opRow] };
        }
        if (/FROM delivery_operations/i.test(text)) {
          return { rows: [{ finding_id: 'finding_1' }] };
        }
        return { rows: [] };
      }),
      release: jest.fn(),
    };
    const pool = { connect: jest.fn(async () => client) } as never;
    const store = new PostgresStore({ pool });

    await expect(store.releaseQuotaForFailedTerminalOperation('ten_1', 'patch_a')).rejects.toThrow(
      /creating_pr|unproven/i,
    );
    const quotaUpdates = (client.query as jest.Mock).mock.calls.filter(([sql]: [string]) =>
      /UPDATE pr_quota_reservations/i.test(sql),
    );
    expect(quotaUpdates).toHaveLength(0);
    // Lock order: tenant FOR UPDATE before finding FOR UPDATE before op FOR UPDATE.
    const sqls = (client.query as jest.Mock).mock.calls.map(([sql]: [string]) => sql);
    const tenantIdx = sqls.findIndex((s) => /FROM tenants/i.test(s) && /FOR UPDATE/i.test(s));
    const findingIdx = sqls.findIndex((s) => /FROM findings/i.test(s) && /FOR UPDATE/i.test(s));
    const opIdx = sqls.findIndex((s) => /FROM delivery_operations/i.test(s) && /FOR UPDATE/i.test(s));
    expect(tenantIdx).toBeGreaterThanOrEqual(0);
    expect(findingIdx).toBeGreaterThan(tenantIdx);
    expect(opIdx).toBeGreaterThan(findingIdx);
  });

  test('M5: period sweep SQL retains linked delivery operations', async () => {
    const client = {
      query: jest.fn(async (text: string) => {
        if (/^BEGIN/i.test(text) || /^COMMIT/i.test(text) || /ROLLBACK/i.test(text)) {
          return { rows: [] };
        }
        if (/FROM tenants/i.test(text)) return { rows: [{ id: 'ten_1', plan: 'developer' }] };
        if (/FROM patches/i.test(text)) return { rows: [{ finding_id: 'finding_1' }] };
        if (/FROM findings/i.test(text)) return { rows: [{ id: 'finding_1' }] };
        if (/FROM pull_requests/i.test(text) && /created_at/i.test(text)) {
          return { rows: [{ count: '0' }] };
        }
        if (/FROM pull_requests/i.test(text)) return { rows: [] };
        if (/FROM delivery_operations/i.test(text) && /lease_expires_at/i.test(text)) {
          return { rows: [] };
        }
        if (/UPDATE delivery_claims/i.test(text)) return { rows: [] };
        if (/FROM delivery_claims/i.test(text)) return { rows: [] };
        if (/UPDATE pr_quota_reservations/i.test(text) && /NOT EXISTS/i.test(text)) {
          return { rows: [] };
        }
        if (/FROM pr_quota_reservations/i.test(text) && /COUNT/i.test(text)) {
          return { rows: [{ count: '0' }] };
        }
        if (/INSERT INTO delivery_claims/i.test(text)) return { rows: [{ id: 'c1' }] };
        if (/INSERT INTO pr_quota_reservations/i.test(text)) return { rows: [{ id: 'q1' }] };
        if (/INSERT INTO delivery_operations/i.test(text)) return { rows: [] };
        return { rows: [] };
      }),
      release: jest.fn(),
    };
    const pool = { connect: jest.fn(async () => client) } as never;
    const store = new PostgresStore({ pool });

    await store.claimDelivery('ten_1', 'patch_a', 'worker-1', 180);

    const sweep = (client.query as jest.Mock).mock.calls.find(
      ([sql]: [string]) =>
        /UPDATE pr_quota_reservations/i.test(sql) &&
        /expires_at < NOW/i.test(sql) &&
        /NOT EXISTS/i.test(sql) &&
        /unresolved_manual_review/i.test(sql),
    );
    expect(sweep).toBeTruthy();
    const sweepSql = (sweep as [string])[0];
    expect(sweepSql).toMatch(/github_request_phase = 'creating_pr'/);
    expect(sweepSql).toMatch(/github_pr_number IS NOT NULL/);
    expect(sweepSql).toMatch(/reconcile_status = 'inconclusive'/);
  });

  test('S5.3: transition SQL uses COALESCE so omitted expectedCommitSha cannot overwrite persisted SHA', async () => {
    const persisted = 'sha_persisted_ours';
    const observed = 'sha_remote_observed';
    const opRow = {
      id: 'dop_1',
      tenant_id: 'ten_1',
      finding_id: 'finding_1',
      patch_id: 'patch_a',
      repository_id: 'repo_1',
      branch_name: 'patchversion/x',
      status: 'remote_branch_ensured',
      expected_commit_sha: persisted,
      worker_id: 'w1',
      lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
      attempt_count: 0,
      max_attempts: 8,
      reconcile_attempt_count: 0,
      max_reconcile_attempts: 8,
      idempotency_key: deliveryOperationIdempotencyKey('ten_1', 'patch_a'),
      reconcile_status: 'none',
      github_request_phase: 'none',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    const client = {
      query: jest.fn(async (text: string, params?: unknown[]) => {
        if (/^BEGIN/i.test(text) || /^COMMIT/i.test(text) || /ROLLBACK/i.test(text)) {
          return { rows: [] };
        }
        if (/FROM tenants/i.test(text)) return { rows: [{ id: 'ten_1' }] };
        if (/FROM findings/i.test(text)) return { rows: [{ id: 'finding_1' }] };
        if (/SELECT finding_id, status FROM delivery_operations/i.test(text)) {
          return { rows: [{ finding_id: 'finding_1', status: 'remote_branch_ensured' }] };
        }
        if (/FROM delivery_operations/i.test(text) && /FOR UPDATE/i.test(text)) {
          return { rows: [opRow] };
        }
        if (/UPDATE delivery_operations/i.test(text)) {
          expect(text).toMatch(/expected_commit_sha = COALESCE/);
          // Omit expected → null param must not clear persisted value (COALESCE keeps column).
          expect(params?.[3]).toBeNull();
          return {
            rows: [
              {
                ...opRow,
                status: 'remote_pr_opened',
                commit_sha: observed,
                github_pr_number: 9,
                expected_commit_sha: persisted,
              },
            ],
          };
        }
        if (/UPDATE delivery_claims/i.test(text) || /UPDATE pr_quota_reservations/i.test(text)) {
          return { rows: [] };
        }
        return { rows: [] };
      }),
      release: jest.fn(),
    };
    const pool = { connect: jest.fn(async () => client) } as unknown as Pool;
    const store = new PostgresStore({ pool });

    const updated = await store.transitionDeliveryOperation({
      tenantId: 'ten_1',
      patchId: 'patch_a',
      workerId: 'w1',
      fromStatus: 'remote_branch_ensured',
      toStatus: 'remote_pr_opened',
      githubPrNumber: 9,
      githubPrUrl: 'https://github.com/acme/app/pull/9',
      commitSha: observed,
      // intentionally omit expectedCommitSha
    });
    expect(updated.expectedCommitSha).toBe(persisted);
    expect(updated.commitSha).toBe(observed);
  });

  test('B2.2: acquireDeliveryOperationLease rejects terminal operation with DeliveryOperationTransitionError and rolls back', async () => {
    const queries: string[] = [];
    const client = {
      query: jest.fn(async (text: string) => {
        queries.push(text);
        if (/FROM tenants/i.test(text)) return { rows: [{ id: 'ten_1' }] };
        if (/SELECT finding_id FROM delivery_operations/i.test(text)) {
          return { rows: [{ finding_id: 'finding_1' }] };
        }
        if (/FROM findings/i.test(text)) return { rows: [{ id: 'finding_1' }] };
        if (/FROM delivery_operations.*FOR UPDATE/i.test(text)) {
          return {
            rows: [
              {
                id: 'dop_1',
                tenant_id: 'ten_1',
                finding_id: 'finding_1',
                patch_id: 'patch_a',
                repository_id: 'repo_1',
                branch_name: 'patchversion/x',
                status: 'failed_terminal',
                worker_id: null,
                lease_expires_at: null,
                attempt_count: 1,
                max_attempts: 8,
                reconcile_attempt_count: 0,
                max_reconcile_attempts: 8,
                idempotency_key: deliveryOperationIdempotencyKey('ten_1', 'patch_a'),
                reconcile_status: 'none',
                github_request_phase: 'none',
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
              },
            ],
          };
        }
        return { rows: [] };
      }),
      release: jest.fn(),
    };
    const pool = { connect: jest.fn(async () => client) } as unknown as Pool;
    const store = new PostgresStore({ pool });

    await expect(
      store.acquireDeliveryOperationLease({
        tenantId: 'ten_1',
        patchId: 'patch_a',
        workerId: 'w_stale',
        leaseSeconds: 120,
      }),
    ).rejects.toBeInstanceOf(DeliveryOperationTransitionError);

    expect(queries.some((q) => /UPDATE delivery_operations/i.test(q))).toBe(false);
    expect(queries.some((q) => /^ROLLBACK/i.test(q.trim()))).toBe(true);
  });

  test('B2.2: transitionDeliveryOperation SQL clears worker_id/lease_expires_at on terminal and fences non-terminal status in WHERE', async () => {
    let capturedSql = '';
    let capturedParams: unknown[] = [];
    const opRow = {
      id: 'dop_1',
      tenant_id: 'ten_1',
      finding_id: 'finding_1',
      patch_id: 'patch_a',
      repository_id: 'repo_1',
      branch_name: 'patchversion/x',
      status: 'remote_pr_opened',
      worker_id: 'w1',
      lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
      attempt_count: 0,
      max_attempts: 8,
      reconcile_attempt_count: 0,
      max_reconcile_attempts: 8,
      idempotency_key: deliveryOperationIdempotencyKey('ten_1', 'patch_a'),
      reconcile_status: 'matched',
      github_request_phase: 'none',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    const client = {
      query: jest.fn(async (text: string, params?: unknown[]) => {
        if (/FROM tenants/i.test(text)) return { rows: [{ id: 'ten_1' }] };
        if (/SELECT finding_id, status FROM delivery_operations/i.test(text)) {
          return { rows: [{ finding_id: 'finding_1', status: 'remote_pr_opened' }] };
        }
        if (/FROM findings/i.test(text)) return { rows: [{ id: 'finding_1' }] };
        if (/FROM delivery_operations.*FOR UPDATE/i.test(text)) return { rows: [opRow] };
        if (/UPDATE delivery_operations/i.test(text)) {
          capturedSql = text;
          capturedParams = params ?? [];
          return {
            rows: [{ ...opRow, status: 'local_persisted', worker_id: null, lease_expires_at: null }],
          };
        }
        return { rows: [] };
      }),
      release: jest.fn(),
    };
    const pool = { connect: jest.fn(async () => client) } as unknown as Pool;
    const store = new PostgresStore({ pool });

    const res = await store.transitionDeliveryOperation({
      tenantId: 'ten_1',
      patchId: 'patch_a',
      workerId: 'w1',
      fromStatus: 'remote_pr_opened',
      toStatus: 'local_persisted',
    });

    expect(res.status).toBe('local_persisted');
    expect(res.workerId).toBeUndefined();
    expect(res.leaseExpiresAt).toBeUndefined();
    expect(capturedSql).toMatch(/worker_id = CASE WHEN \$21::boolean THEN NULL ELSE worker_id END/i);
    expect(capturedSql).toMatch(/lease_expires_at = CASE WHEN \$21::boolean THEN NULL ELSE lease_expires_at END/i);
    expect(capturedSql).toMatch(/status NOT IN \('local_persisted', 'failed_terminal', 'unresolved_manual_review'\)/i);
    expect(capturedParams[20]).toBe(true); // $21 enteringTerminal
    expect(capturedParams[21]).toBe('remote_pr_opened'); // $22 fromStatus
    expect(capturedParams[22]).toBe(true); // $23 requireLease
    expect(capturedParams[23]).toBe('w1'); // $24 workerId

    // Terminal transition must not extend delivery_claims or pr_quota_reservations
    const allSql = (client.query as jest.Mock).mock.calls.map(([s]: [string]) => s);
    expect(allSql.some((s) => /UPDATE delivery_claims/i.test(s))).toBe(false);
    expect(allSql.some((s) => /UPDATE pr_quota_reservations/i.test(s))).toBe(false);
  });
});
