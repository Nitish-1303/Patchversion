import { Pool } from 'pg';
import { PostgresStore } from '../src/db/postgres-store';
import { WorkflowOrchestrator } from '../src/jobs/orchestrator';
import { GitHubClient } from '../src/github/client';
import { OfflineMockTransport } from '../src/github/transport';
import { QuotaExceededError } from '../src/billing/quota';
import { PatchPrConflictError } from '../src/jobs/delivery-errors';

function pgError(opts: {
  code: string;
  constraint?: string;
  message?: string;
  detail?: string;
}): Error {
  const err = new Error(opts.message || `PG ${opts.code}`) as Error & {
    code: string;
    constraint?: string;
    detail?: string;
  };
  err.code = opts.code;
  if (opts.constraint) err.constraint = opts.constraint;
  if (opts.detail) err.detail = opts.detail;
  return err;
}

type QueryHandler = (text: string, params?: unknown[]) => Promise<{ rows: unknown[] }> | { rows: unknown[] };

function mockClaimPool(queryImpl: QueryHandler) {
  const client = {
    query: jest.fn(async (text: string, params?: unknown[]) => queryImpl(text, params)),
    release: jest.fn(),
  };
  const pool = {
    connect: jest.fn(async () => client),
  } as unknown as Pool;
  return { pool, client };
}

/** Happy-path query responses until INSERT INTO delivery_claims. */
function baseClaimQueries(onInsert: () => never | { rows: unknown[] }): QueryHandler {
  return (text: string) => {
    if (/^BEGIN/i.test(text) || /^COMMIT/i.test(text) || /ROLLBACK/i.test(text)) {
      return { rows: [] };
    }
    if (/FROM tenants/i.test(text)) {
      return { rows: [{ id: 'ten_1', plan: 'developer' }] };
    }
    if (/FROM patches/i.test(text)) {
      return { rows: [{ finding_id: 'finding_1' }] };
    }
    if (/FROM findings/i.test(text)) {
      return { rows: [{ id: 'finding_1' }] };
    }
    if (/FROM pull_requests/i.test(text) && /created_at/i.test(text)) {
      return { rows: [{ count: '0' }] };
    }
    if (/FROM pull_requests/i.test(text)) {
      return { rows: [] };
    }
    if (/UPDATE delivery_claims/i.test(text)) {
      return { rows: [] };
    }
    if (/FROM delivery_claims/i.test(text)) {
      return { rows: [] };
    }
    if (/UPDATE pr_quota_reservations/i.test(text)) {
      return { rows: [] };
    }
    if (/FROM pr_quota_reservations/i.test(text)) {
      return { rows: [{ count: '0' }] };
    }
    if (/INSERT INTO delivery_claims/i.test(text)) {
      return onInsert();
    }
    if (/INSERT INTO pr_quota_reservations/i.test(text)) {
      return { rows: [{ id: 'qres_1' }] };
    }
    return { rows: [] };
  };
}

describe('claimDelivery unexpected PostgreSQL error propagation', () => {
  test('active-finding uniqueness 23505 returns false (known conflict)', async () => {
    const { pool } = mockClaimPool(
      baseClaimQueries(() => {
        throw pgError({
          code: '23505',
          constraint: 'uq_delivery_claims_active_finding',
          detail: 'Key (finding_id)=(finding_1) already exists.',
        });
      }),
    );

    const store = new PostgresStore({ pool });
    await expect(store.claimDelivery('ten_1', 'patch_a', 'worker-1')).resolves.toBe(false);
  });

  test('duplicate patch_id claim uniqueness 23505 returns false', async () => {
    const { pool } = mockClaimPool(
      baseClaimQueries(() => {
        throw pgError({
          code: '23505',
          constraint: 'delivery_claims_patch_id_key',
          detail: 'Key (patch_id)=(patch_a) already exists.',
        });
      }),
    );

    const store = new PostgresStore({ pool });
    await expect(store.claimDelivery('ten_1', 'patch_a', 'worker-1')).resolves.toBe(false);
  });

  test('unexpected SQL failure is propagated (not false)', async () => {
    const { pool } = mockClaimPool(async (text) => {
      if (/^BEGIN/i.test(text) || /ROLLBACK/i.test(text)) return { rows: [] };
      if (/FROM tenants/i.test(text)) {
        throw pgError({ code: '42601', message: 'syntax error at or near SELECT' });
      }
      return { rows: [] };
    });

    const store = new PostgresStore({ pool });
    await expect(store.claimDelivery('ten_1', 'patch_a', 'worker-1')).rejects.toMatchObject({
      code: '42601',
    });
  });

  test('connection failure is propagated (not false)', async () => {
    const pool = {
      connect: jest.fn(async () => {
        throw pgError({
          code: '57P01',
          message: 'terminating connection due to administrator command',
        });
      }),
    } as unknown as Pool;

    const store = new PostgresStore({ pool });
    await expect(store.claimDelivery('ten_1', 'patch_a', 'worker-1')).rejects.toMatchObject({
      code: '57P01',
    });
  });

  test('permission failure is propagated (not false)', async () => {
    const { pool } = mockClaimPool(async (text) => {
      if (/^BEGIN/i.test(text) || /ROLLBACK/i.test(text)) return { rows: [] };
      if (/FROM tenants/i.test(text)) {
        throw pgError({
          code: '42501',
          message: 'permission denied for table tenants',
        });
      }
      return { rows: [] };
    });

    const store = new PostgresStore({ pool });
    await expect(store.claimDelivery('ten_1', 'patch_a', 'worker-1')).rejects.toMatchObject({
      code: '42501',
    });
  });

  test('unrelated uniqueness violation is propagated (not claim refusal)', async () => {
    const { pool } = mockClaimPool((text) => {
      if (/INSERT INTO delivery_claims/i.test(text)) {
        return { rows: [{ id: 'claim_1' }] };
      }
      if (/INSERT INTO pr_quota_reservations/i.test(text)) {
        throw pgError({
          code: '23505',
          constraint: 'uq_pr_quota_reservations_patch_period',
          detail: 'Key (patch_id, period_start)=(...) already exists.',
        });
      }
      return baseClaimQueries(() => ({ rows: [{ id: 'claim_1' }] }))(text) as { rows: unknown[] };
    });

    const store = new PostgresStore({ pool });
    await expect(store.claimDelivery('ten_1', 'patch_a', 'worker-1')).rejects.toMatchObject({
      code: '23505',
      constraint: 'uq_pr_quota_reservations_patch_period',
    });
  });

  test('tenant not-found still throws', async () => {
    const { pool } = mockClaimPool(async (text) => {
      if (/^BEGIN/i.test(text) || /ROLLBACK/i.test(text)) return { rows: [] };
      if (/FROM tenants/i.test(text)) return { rows: [] };
      return { rows: [] };
    });

    const store = new PostgresStore({ pool });
    await expect(store.claimDelivery('missing', 'patch_a', 'worker-1')).rejects.toThrow(
      /Tenant missing not found/,
    );
  });

  test('QuotaExceededError still propagates', async () => {
    const { pool } = mockClaimPool(async (text) => {
      if (/^BEGIN/i.test(text) || /ROLLBACK/i.test(text)) return { rows: [] };
      if (/FROM tenants/i.test(text)) return { rows: [{ id: 'ten_1', plan: 'developer' }] };
      if (/FROM patches/i.test(text)) return { rows: [{ finding_id: 'finding_1' }] };
      if (/FROM findings/i.test(text)) return { rows: [{ id: 'finding_1' }] };
      if (/FROM pull_requests/i.test(text) && /created_at/i.test(text)) {
        return { rows: [{ count: '50' }] };
      }
      if (/FROM pull_requests/i.test(text)) return { rows: [] };
      if (/UPDATE delivery_claims/i.test(text)) return { rows: [] };
      if (/FROM delivery_claims/i.test(text)) return { rows: [] };
      if (/pr_quota_reservations/i.test(text)) return { rows: [{ count: '0' }] };
      return { rows: [] };
    });

    const store = new PostgresStore({ pool });
    await expect(store.claimDelivery('ten_1', 'patch_a', 'worker-1')).rejects.toBeInstanceOf(
      QuotaExceededError,
    );
  });
});

/** Minimal durable-op stubs so claim-path regressions still reach claimDelivery. */
function deliveryOpStubs() {
  return {
    ensureDeliveryOperation: jest.fn(async () => {
      throw new Error('ensureDeliveryOperation should not run before claim resolution');
    }),
    acquireDeliveryOperationLease: jest.fn(async () => {
      throw new Error('acquireDeliveryOperationLease should not run before claim resolution');
    }),
    transitionDeliveryOperation: jest.fn(async () => {
      throw new Error('transitionDeliveryOperation should not run before claim resolution');
    }),
    beginCreatingPrPhase: jest.fn(async () => {
      throw new Error('beginCreatingPrPhase should not run before claim resolution');
    }),
    getDeliveryOperation: jest.fn(async () => null),
  };
}

describe('orchestrator does not map claim DB failures to already-in-progress', () => {
  test('permission failure from claimDelivery propagates verbatim', async () => {
    const patch = {
      id: 'patch_err',
      findingId: 'finding_err',
      diffContent: 'diff --git a/x b/x\n',
      tenantId: 'ten_err',
    };
    const db = {
      getUser: jest.fn(async () => ({ id: 'usr_err', tenantId: 'ten_err', role: 'owner' })),
      getPatch: jest.fn(async () => patch),
      getPullRequestByFinding: jest.fn(async () => null),
      getTenant: jest.fn(async () => ({ id: 'ten_err', plan: 'developer' })),
      getMonthlyPullRequestCount: jest.fn(async () => 0),
      claimDelivery: jest.fn(async () => {
        throw pgError({
          code: '42501',
          message: 'permission denied for table delivery_claims',
        });
      }),
      releaseDeliveryClaim: jest.fn(async () => undefined),
      ...deliveryOpStubs(),
    };

    const github = new GitHubClient(
      { appId: '1', privateKey: 'x', webhookSecret: 's' },
      new OfflineMockTransport(),
    );
    const orch = new WorkflowOrchestrator(db as never, github, undefined, {
      workerId: 'test-worker',
    });

    try {
      await orch.deliverPullRequest('ten_err', 'patch_err', 'usr_err');
      fail('expected permission error');
    } catch (err) {
      expect(err).toMatchObject({
        code: '42501',
        message: expect.stringMatching(/permission denied/i),
      });
      expect(String((err as Error).message)).not.toMatch(/already in progress/i);
    }
  });

  test('known claim refusal (false) still becomes already-in-progress when no PR exists', async () => {
    const patch = {
      id: 'patch_busy',
      findingId: 'finding_busy',
      diffContent: 'diff --git a/x b/x\n',
      tenantId: 'ten_busy',
    };
    const db = {
      getUser: jest.fn(async () => ({ id: 'usr_busy', tenantId: 'ten_busy', role: 'owner' })),
      getPatch: jest.fn(async () => patch),
      getPullRequestByFinding: jest.fn(async () => null),
      getTenant: jest.fn(async () => ({ id: 'ten_busy', plan: 'developer' })),
      getMonthlyPullRequestCount: jest.fn(async () => 0),
      claimDelivery: jest.fn(async () => false),
      releaseDeliveryClaim: jest.fn(async () => undefined),
      ...deliveryOpStubs(),
    };

    const github = new GitHubClient(
      { appId: '1', privateKey: 'x', webhookSecret: 's' },
      new OfflineMockTransport(),
    );
    const orch = new WorkflowOrchestrator(db as never, github, undefined, {
      workerId: 'test-worker',
    });

    await expect(orch.deliverPullRequest('ten_busy', 'patch_busy', 'usr_busy')).rejects.toThrow(
      /already in progress for patch patch_busy/,
    );
  });

  test('PatchPrConflictError when race PR appears after false claim', async () => {
    const patch = {
      id: 'patch_sib',
      findingId: 'finding_sib',
      diffContent: 'diff --git a/x b/x\n',
      tenantId: 'ten_sib',
    };
    const existing = {
      id: 'pr_other',
      patchId: 'patch_other',
      findingId: 'finding_sib',
    };
    let findingLookup = 0;
    const db = {
      getUser: jest.fn(async () => ({ id: 'usr_sib', tenantId: 'ten_sib', role: 'owner' })),
      getPatch: jest.fn(async () => patch),
      getPullRequestByFinding: jest.fn(async () => {
        findingLookup += 1;
        return findingLookup === 1 ? null : existing;
      }),
      getTenant: jest.fn(async () => ({ id: 'ten_sib', plan: 'developer' })),
      getMonthlyPullRequestCount: jest.fn(async () => 0),
      claimDelivery: jest.fn(async () => false),
      releaseDeliveryClaim: jest.fn(async () => undefined),
      ...deliveryOpStubs(),
    };

    const github = new GitHubClient(
      { appId: '1', privateKey: 'x', webhookSecret: 's' },
      new OfflineMockTransport(),
    );
    const orch = new WorkflowOrchestrator(db as never, github, undefined, {
      workerId: 'test-worker',
    });

    await expect(orch.deliverPullRequest('ten_sib', 'patch_sib', 'usr_sib')).rejects.toBeInstanceOf(
      PatchPrConflictError,
    );
  });
});
