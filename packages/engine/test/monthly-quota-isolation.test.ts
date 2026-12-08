import fs from 'fs';
import path from 'path';
import os from 'os';
import { createTwoFilesPatch } from 'diff';
import { PatchversionDatabase } from '../src/db/database';
import { GitHubClient } from '../src/github/client';
import { OfflineMockTransport } from '../src';
import { WorkflowOrchestrator } from '../src/jobs/orchestrator';
import {
  QuotaExceededError,
  classifyDeliveryQuotaEligibility,
  nextUtcMonthStart,
  resolvePullRequestBillingPeriodStart,
  startOfUtcMonth,
  verifyPostClaimQuotaAuthorization,
  type DeliveryQuotaState,
} from '../src/billing/quota';
import { DeliveryReservationInvariantError } from '../src/jobs/delivery-errors';

function previousUtcMonthStart(now = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1, 0, 0, 0, 0));
}

describe('Batch 4A: pure quota eligibility classifier & post-claim verifier', () => {
  const currentMonth = startOfUtcMonth().toISOString();
  const prevMonth = previousUtcMonthStart().toISOString();

  test('distinguishes terminal, reuse_reserved, prior-month unlimited, released, and invariant errors', () => {
    // Terminal op -> Option 3A
    expect(
      classifyDeliveryQuotaEligibility({
        tenantId: 't1',
        patchId: 'p1',
        currentPeriodStart: currentMonth,
        operation: { status: 'unresolved_manual_review', reservationId: 'q1', periodStart: prevMonth },
        linkedReservation: null,
        hasReservationHistory: true,
        hasCommittedReservation: false,
      }),
    ).toEqual({ decision: 'terminal_operation', operationStatus: 'unresolved_manual_review' });

    // Valid prior-month reserved row -> reuse_reserved
    expect(
      classifyDeliveryQuotaEligibility({
        tenantId: 't1',
        patchId: 'p1',
        currentPeriodStart: currentMonth,
        operation: { status: 'remote_pr_opened', reservationId: 'q_prev', periodStart: prevMonth },
        linkedReservation: {
          id: 'q_prev',
          tenantId: 't1',
          patchId: 'p1',
          periodStart: prevMonth,
          status: 'reserved',
        },
        hasReservationHistory: true,
        hasCommittedReservation: false,
      }),
    ).toEqual({
      decision: 'reuse_reserved',
      reservationId: 'q_prev',
      periodStart: prevMonth,
      isPriorMonth: true,
    });

    // Released prior-month reservation -> require_fresh_current_month + rebindOperation
    expect(
      classifyDeliveryQuotaEligibility({
        tenantId: 't1',
        patchId: 'p1',
        currentPeriodStart: currentMonth,
        operation: { status: 'failed_needs_reconcile', reservationId: 'q_prev', periodStart: prevMonth },
        linkedReservation: {
          id: 'q_prev',
          tenantId: 't1',
          patchId: 'p1',
          periodStart: prevMonth,
          status: 'released',
        },
        hasReservationHistory: true,
        hasCommittedReservation: false,
      }),
    ).toEqual({
      decision: 'require_fresh_current_month',
      reason: 'released_reservation',
      rebindOperation: true,
    });

    // Prior-month unlimited (no reservationId AND zero reservation history) -> reuse_prior_unlimited_period
    expect(
      classifyDeliveryQuotaEligibility({
        tenantId: 't1',
        patchId: 'p1',
        currentPeriodStart: currentMonth,
        operation: { status: 'failed_needs_reconcile', reservationId: null, periodStart: prevMonth },
        linkedReservation: null,
        hasReservationHistory: false,
        hasCommittedReservation: false,
      }),
    ).toEqual({ decision: 'reuse_prior_unlimited_period', periodStart: prevMonth });

    // Unlinked prior-month op WITH prior released history -> NOT unlimited! Must require fresh Month M quota.
    expect(
      classifyDeliveryQuotaEligibility({
        tenantId: 't1',
        patchId: 'p1',
        currentPeriodStart: currentMonth,
        operation: { status: 'failed_needs_reconcile', reservationId: null, periodStart: prevMonth },
        linkedReservation: null,
        hasReservationHistory: true,
        hasCommittedReservation: false,
      }),
    ).toEqual({
      decision: 'require_fresh_current_month',
      reason: 'unlinked_with_reservation_history',
      rebindOperation: true,
    });

    // Same-month unlimited downgrade -> enforce Month M quota
    expect(
      classifyDeliveryQuotaEligibility({
        tenantId: 't1',
        patchId: 'p1',
        currentPeriodStart: currentMonth,
        operation: { status: 'claimed', reservationId: null, periodStart: currentMonth },
        linkedReservation: null,
        hasReservationHistory: false,
        hasCommittedReservation: false,
      }),
    ).toEqual({
      decision: 'require_fresh_current_month',
      reason: 'same_month_unlimited_downgrade',
      rebindOperation: true,
    });

    // Missing / foreign tenant / foreign patch / orphaned committed -> fail closed
    expect(
      classifyDeliveryQuotaEligibility({
        tenantId: 't1',
        patchId: 'p1',
        currentPeriodStart: currentMonth,
        operation: { status: 'claimed', reservationId: 'q_missing', periodStart: currentMonth },
        linkedReservation: null,
        hasReservationHistory: false,
        hasCommittedReservation: false,
      }),
    ).toMatchObject({ decision: 'fail_closed_invariant', reason: 'missing_reservation' });

    expect(
      classifyDeliveryQuotaEligibility({
        tenantId: 't1',
        patchId: 'p1',
        currentPeriodStart: currentMonth,
        operation: { status: 'claimed', reservationId: 'q_foreign', periodStart: currentMonth },
        linkedReservation: {
          id: 'q_foreign',
          tenantId: 't_other',
          patchId: 'p1',
          periodStart: currentMonth,
          status: 'reserved',
        },
        hasReservationHistory: false,
        hasCommittedReservation: false,
      }),
    ).toMatchObject({ decision: 'fail_closed_invariant', reason: 'tenant_mismatch' });

    expect(
      classifyDeliveryQuotaEligibility({
        tenantId: 't1',
        patchId: 'p1',
        currentPeriodStart: currentMonth,
        operation: { status: 'claimed', reservationId: 'q_other_patch', periodStart: currentMonth },
        linkedReservation: {
          id: 'q_other_patch',
          tenantId: 't1',
          patchId: 'p_other',
          periodStart: currentMonth,
          status: 'reserved',
        },
        hasReservationHistory: false,
        hasCommittedReservation: false,
      }),
    ).toMatchObject({ decision: 'fail_closed_invariant', reason: 'patch_mismatch' });

    expect(
      classifyDeliveryQuotaEligibility({
        tenantId: 't1',
        patchId: 'p1',
        currentPeriodStart: currentMonth,
        operation: { status: 'claimed', reservationId: 'q_committed', periodStart: currentMonth },
        linkedReservation: {
          id: 'q_committed',
          tenantId: 't1',
          patchId: 'p1',
          periodStart: currentMonth,
          status: 'committed',
        },
        hasReservationHistory: true,
        hasCommittedReservation: true,
      }),
    ).toMatchObject({ decision: 'fail_closed_invariant', reason: 'operation_ownership_mismatch' });
  });

  test('verifyPostClaimQuotaAuthorization enforces claim, reservation, and operation lease ownership & validity', () => {
    const baseState: DeliveryQuotaState = {
      currentPeriodStart: currentMonth,
      plan: 'developer',
      limit: 1,
      eligibility: {
        decision: 'reuse_reserved',
        reservationId: 'q_1',
        periodStart: currentMonth,
        isPriorMonth: false,
      },
      activeReservation: {
        id: 'q_1',
        tenantId: 't1',
        patchId: 'p1',
        periodStart: currentMonth,
        status: 'reserved',
        workerId: 'w1',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        isExpired: false,
        isPriorMonth: false,
      },
      deliveryClaim: {
        id: 'c_1',
        tenantId: 't1',
        patchId: 'p1',
        workerId: 'w1',
        status: 'active',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        isExpired: false,
      },
      hasReservationHistory: true,
      hasCommittedReservation: false,
      reservationTableAvailable: true,
      operation: {
        status: 'remote_branch_ensured',
        reservationId: 'q_1',
        periodStart: currentMonth,
        workerId: 'w1',
        leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
        isLeaseExpired: false,
      },
    };

    expect(
      verifyPostClaimQuotaAuthorization(baseState, {
        tenantId: 't1',
        patchId: 'p1',
        workerId: 'w1',
        requireOperationLease: true,
      }),
    ).toEqual({ ok: true, fallbackToCountCheck: false });

    // Expired claim must fail even when reservation and op lease look valid
    const expiredClaim = verifyPostClaimQuotaAuthorization(
      { ...baseState, deliveryClaim: { ...baseState.deliveryClaim!, isExpired: true } },
      { tenantId: 't1', patchId: 'p1', workerId: 'w1', requireOperationLease: true },
    );
    expect(expiredClaim.ok).toBe(false);
    if (!expiredClaim.ok) {
      expect(expiredClaim.reason).toBe('claim_expired');
      expect(expiredClaim.skipReleaseClaim).toBe(false);
    }

    // Claim taken over by w2 -> ownershipTransferred + skipReleaseClaim = true
    const claimTaken = verifyPostClaimQuotaAuthorization(
      { ...baseState, deliveryClaim: { ...baseState.deliveryClaim!, workerId: 'w2' } },
      { tenantId: 't1', patchId: 'p1', workerId: 'w1', requireOperationLease: true },
    );
    expect(claimTaken.ok).toBe(false);
    if (!claimTaken.ok) {
      expect(claimTaken.reason).toBe('claim_taken_over');
      expect(claimTaken.ownershipTransferred).toBe(true);
      expect(claimTaken.skipReleaseClaim).toBe(true);
    }

    // Operation lease taken over by w2 -> ownershipTransferred + skipReleaseClaim = true
    const opLeaseTaken = verifyPostClaimQuotaAuthorization(
      { ...baseState, operation: { ...baseState.operation!, workerId: 'w2' } },
      { tenantId: 't1', patchId: 'p1', workerId: 'w1', requireOperationLease: true },
    );
    expect(opLeaseTaken.ok).toBe(false);
    if (!opLeaseTaken.ok) {
      expect(opLeaseTaken.reason).toBe('operation_lease_taken_over');
      expect(opLeaseTaken.ownershipTransferred).toBe(true);
      expect(opLeaseTaken.skipReleaseClaim).toBe(true);
    }

    // Expired operation lease -> fails at pre-GitHub-POST gate
    const opLeaseExpired = verifyPostClaimQuotaAuthorization(
      { ...baseState, operation: { ...baseState.operation!, isLeaseExpired: true } },
      { tenantId: 't1', patchId: 'p1', workerId: 'w1', requireOperationLease: true },
    );
    expect(opLeaseExpired.ok).toBe(false);
    if (!opLeaseExpired.ok) {
      expect(opLeaseExpired.reason).toBe('operation_lease_expired');
    }

    // Reservation taken over by w2 -> skipReleaseClaim = true
    const resTaken = verifyPostClaimQuotaAuthorization(
      { ...baseState, activeReservation: { ...baseState.activeReservation!, workerId: 'w2' } },
      { tenantId: 't1', patchId: 'p1', workerId: 'w1', requireOperationLease: false },
    );
    expect(resTaken.ok).toBe(false);
    if (!resTaken.ok) {
      expect(resTaken.reason).toBe('reservation_taken_over');
      expect(resTaken.ownershipTransferred).toBe(true);
      expect(resTaken.skipReleaseClaim).toBe(true);
    }

    // F2 pre-operation (op == null) UTC midnight rollover:
    // unexpired worker-owned prior-month reservation succeeds; future/expired/foreign/invalid fail closed.
    const preOpBase: DeliveryQuotaState = {
      ...baseState,
      eligibility: { decision: 'require_fresh_current_month', reason: 'no_operation', rebindOperation: false },
      operation: undefined,
      activeReservation: {
        ...baseState.activeReservation!,
        periodStart: prevMonth,
        isPriorMonth: true,
        isExpired: false,
      },
    };
    expect(
      verifyPostClaimQuotaAuthorization(preOpBase, {
        tenantId: 't1',
        patchId: 'p1',
        workerId: 'w1',
        requireOperationLease: false,
      }),
    ).toEqual({ ok: true, fallbackToCountCheck: false });

    const futureMonth = nextUtcMonthStart(new Date(currentMonth)).toISOString();
    const preOpFuture = verifyPostClaimQuotaAuthorization(
      {
        ...preOpBase,
        activeReservation: { ...preOpBase.activeReservation!, periodStart: futureMonth, isPriorMonth: false },
      },
      { tenantId: 't1', patchId: 'p1', workerId: 'w1', requireOperationLease: false },
    );
    expect(preOpFuture.ok).toBe(false);
    if (!preOpFuture.ok) expect(preOpFuture.reason).toBe('reservation_linkage_mismatch');

    const preOpExpired = verifyPostClaimQuotaAuthorization(
      {
        ...preOpBase,
        activeReservation: { ...preOpBase.activeReservation!, isExpired: true },
      },
      { tenantId: 't1', patchId: 'p1', workerId: 'w1', requireOperationLease: false },
    );
    expect(preOpExpired.ok).toBe(false);
    if (!preOpExpired.ok) expect(preOpExpired.reason).toBe('reservation_expired');

    const preOpForeignTenant = verifyPostClaimQuotaAuthorization(
      {
        ...preOpBase,
        activeReservation: { ...preOpBase.activeReservation!, tenantId: 't_other' },
      },
      { tenantId: 't1', patchId: 'p1', workerId: 'w1', requireOperationLease: false },
    );
    expect(preOpForeignTenant.ok).toBe(false);
    if (!preOpForeignTenant.ok) expect(preOpForeignTenant.reason).toBe('invariant_violation');

    const preOpInvalidStatus = verifyPostClaimQuotaAuthorization(
      {
        ...preOpBase,
        activeReservation: { ...preOpBase.activeReservation!, status: 'released' },
      },
      { tenantId: 't1', patchId: 'p1', workerId: 'w1', requireOperationLease: false },
    );
    expect(preOpInvalidStatus.ok).toBe(false);
    if (!preOpInvalidStatus.ok) expect(preOpInvalidStatus.reason).toBe('reservation_missing_or_released');
  });

  test('resolvePullRequestBillingPeriodStart prefers committed reservation > op > prCreatedAt', () => {
    expect(
      resolvePullRequestBillingPeriodStart({
        prCreatedAt: '2026-11-15T12:00:00.000Z',
        reservationPeriodStart: '2026-10-01T00:00:00.000Z',
        operationPeriodStart: '2026-09-01T00:00:00.000Z',
      }),
    ).toBe('2026-10-01T00:00:00.000Z');
    expect(
      resolvePullRequestBillingPeriodStart({
        prCreatedAt: '2026-11-15T12:00:00.000Z',
        reservationPeriodStart: null,
        operationPeriodStart: '2026-10-01T00:00:00.000Z',
      }),
    ).toBe('2026-10-01T00:00:00.000Z');
    expect(
      resolvePullRequestBillingPeriodStart({
        prCreatedAt: '2026-11-15T12:00:00.000Z',
      }),
    ).toBe('2026-11-01T00:00:00.000Z');
    expect(nextUtcMonthStart(new Date('2026-12-15T00:00:00.000Z')).toISOString()).toBe(
      '2027-01-01T00:00:00.000Z',
    );
  });
});

describe('Batch 4A: JSON store & WorkflowOrchestrator strict UTC monthly quota isolation', () => {
  let tmpDir: string;
  let db: PatchversionDatabase;
  let github: GitHubClient;
  let orchestrator: WorkflowOrchestrator;
  let prCreateCount: number;

  const tenantId = 'ten_b4';
  const foreignTenantId = 'ten_b4_foreign';
  const userId = 'usr_b4';
  const repoId = 'repo_b4';
  const currentMonth = startOfUtcMonth();
  const currentMonthIso = currentMonth.toISOString();
  const prevMonth = previousUtcMonthStart();
  const prevMonthIso = prevMonth.toISOString();

  type RawStoreData = {
    prQuotaReservations: Record<
      string,
      {
        id: string;
        tenantId: string;
        patchId: string;
        periodStart: string;
        status: 'reserved' | 'committed' | 'released';
        workerId: string;
        createdAt: string;
        expiresAt: string;
        committedAt?: string;
      }
    >;
    deliveryOperations: Record<
      string,
      {
        id: string;
        tenantId: string;
        patchId: string;
        status: string;
        reservationId?: string;
        periodStart?: string;
        workerId?: string;
        leaseExpiresAt?: string;
        githubPrNumber?: number;
        githubPrUrl?: string;
        githubRequestPhase?: string;
      }
    >;
    deliveryClaims: Record<
      string,
      {
        id: string;
        tenantId: string;
        patchId: string;
        findingId?: string;
        workerId: string;
        status: 'active' | 'released' | 'completed';
        claimedAt: string;
        expiresAt: string;
      }
    >;
  };

  function rawData(): RawStoreData {
    const data = (db as unknown as { data: RawStoreData }).data;
    if (!data.prQuotaReservations) {
      data.prQuotaReservations = {};
    }
    return data;
  }

  function saveRaw(): void {
    (db as unknown as { save: () => void }).save();
  }

  function seedFindingAndApprovedPatch(
    tId: string,
    rId: string,
    uId: string,
    fId: string,
    pId: string,
    pkgName: string,
  ) {
    db.saveFinding(tId, rId, {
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
    const diff = createTwoFilesPatch('a/index.js', 'b/index.js', 'old\n', `new_${pId}\n`);
    const patch = db.savePatch(tId, fId, diff, undefined, pId);
    db.saveValidation(tId, patch.id, {
      status: 'passed',
      proof: {
        id: `proof_${pId}`,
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
    const approval = db.approvePatch(tId, patch.id, uId, patch.diffHash);
    return { patch, approval };
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'batch4a-json-'));
    db = new PatchversionDatabase(tmpDir);
    prCreateCount = 0;

    github = new GitHubClient(
      { appId: '1', privateKey: 'x', webhookSecret: 's' },
      new OfflineMockTransport(),
    );
    jest.spyOn(github, 'isConfigured').mockReturnValue(false);
    jest.spyOn(github, 'getBranchHeadSha').mockResolvedValue('base_sha_b4');
    jest.spyOn(github, 'createBranch').mockResolvedValue(undefined as never);
    jest.spyOn(github, 'commitPatchToBranch').mockResolvedValue({
      commitSha: 'commit_sha_b4',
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
        number: 100 + prCreateCount,
        url: `https://api.github.com/repos/acme/app/pulls/${100 + prCreateCount}`,
        htmlUrl: `https://github.com/acme/app/pull/${100 + prCreateCount}`,
        branch: 'patchversion/pkg-2.0.0',
        commitSha: 'commit_sha_b4',
        title: 't',
        body: 'b',
        state: 'open' as const,
        isDraft: true,
        isSimulation: false,
      };
    });

    orchestrator = new WorkflowOrchestrator(db, github, undefined, { workerId: 'worker-a' });

    db.createTenant('Tenant B4', tenantId);
    db.updateTenantPlan(tenantId, 'developer');
    db.createUser(tenantId, 'b4@example.com', 'owner', 'b4-owner', undefined, userId);
    const inst = db.saveInstallation(tenantId, 4001, 'acme');
    db.saveRepository(tenantId, inst.id, {
      id: repoId,
      githubRepoId: 40010,
      fullName: 'acme/app',
      owner: 'acme',
      name: 'app',
      defaultBranch: 'main',
      isPrivate: false,
      isDemo: true,
    });

    db.createTenant('Foreign Tenant', foreignTenantId);
    db.updateTenantPlan(foreignTenantId, 'developer');
    db.createUser(foreignTenantId, 'f@example.com', 'owner', 'f-owner', undefined, 'usr_foreign');
    const fInst = db.saveInstallation(foreignTenantId, 4002, 'foreign-org');
    db.saveRepository(foreignTenantId, fInst.id, {
      id: 'repo_foreign',
      githubRepoId: 40020,
      fullName: 'foreign-org/app',
      owner: 'foreign-org',
      name: 'app',
      defaultBranch: 'main',
      isPrivate: false,
      isDemo: true,
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('1. fresh same-month reservation succeeds even when another PR reaches limit before post-claim check', async () => {
    seedFindingAndApprovedPatch(tenantId, repoId, userId, 'f_a', 'p_a', 'pkg-a');
    const { approval: approvalB } = seedFindingAndApprovedPatch(
      tenantId,
      repoId,
      userId,
      'f_b',
      'p_b',
      'pkg-b',
    );

    // Inject a legitimate persisted PR right after claimDelivery succeeds (before post-claim check).
    const origClaim = db.claimDelivery.bind(db);
    jest.spyOn(db, 'claimDelivery').mockImplementation((tId, pId, wId, ttl) => {
      const ok = origClaim(tId, pId, wId, ttl);
      if (ok && pId === 'p_a') {
        db.savePullRequest(tenantId, {
          repositoryId: repoId,
          findingId: 'f_b',
          patchId: 'p_b',
          approvalId: approvalB.id,
          githubPrNumber: 901,
          githubPrUrl: 'https://github.com/acme/app/pull/901',
          branchName: 'patchversion/pkg-b-2.0.0',
          commitSha: 'sha_b',
          isDraft: true,
          isSimulation: false,
        });
      }
      return ok;
    });

    // Persisted PR count is now 1 === limit (1), yet p_a's secured reservation must NOT be falsely rejected!
    const pr = await orchestrator.deliverPullRequest(tenantId, 'p_a', userId);
    expect(pr.patchId).toBe('p_a');
    expect(prCreateCount).toBe(1);
    const qresA = Object.values(rawData().prQuotaReservations).find(r => r.patchId === 'p_a');
    expect(qresA?.status).toBe('committed');
  });

  test('2. same-month reservation reuse succeeds without redundant post-claim count check', async () => {
    seedFindingAndApprovedPatch(tenantId, repoId, userId, 'f_a', 'p_a', 'pkg-a');
    const { approval: approvalB } = seedFindingAndApprovedPatch(
      tenantId,
      repoId,
      userId,
      'f_b',
      'p_b',
      'pkg-b',
    );

    // p_a acquired same-month reservation and reached failed_needs_reconcile.
    expect(db.claimDelivery(tenantId, 'p_a', 'worker-old', 180)).toBe(true);
    db.ensureDeliveryOperation({ tenantId, patchId: 'p_a', branchName: 'patchversion/pkg-a-2.0.0' });
    db.acquireDeliveryOperationLease({ tenantId, patchId: 'p_a', workerId: 'worker-old', leaseSeconds: 60 });
    db.transitionDeliveryOperation({
      tenantId,
      patchId: 'p_a',
      workerId: 'worker-old',
      fromStatus: 'claimed',
      toStatus: 'failed_needs_reconcile',
    });
    db.releaseDeliveryClaim(tenantId, 'p_a', 'released', 'worker-old');
    rawData().deliveryOperations['p_a'].leaseExpiresAt = new Date(Date.now() - 10_000).toISOString();
    saveRaw();

    // Another PR persists so Month M persisted count === 1 (limit).
    db.savePullRequest(tenantId, {
      repositoryId: repoId,
      findingId: 'f_b',
      patchId: 'p_b',
      approvalId: approvalB.id,
      githubPrNumber: 902,
      githubPrUrl: 'https://github.com/acme/app/pull/902',
      branchName: 'patchversion/pkg-b-2.0.0',
      commitSha: 'sha_b',
      isDraft: true,
      isSimulation: false,
    });

    const pr = await orchestrator.deliverPullRequest(tenantId, 'p_a', userId);
    expect(pr.patchId).toBe('p_a');
    expect(prCreateCount).toBe(1);
  });

  test('3. prior-month reservation reuse succeeds when Month M is full & retains M-1 attribution', async () => {
    seedFindingAndApprovedPatch(tenantId, repoId, userId, 'f_a', 'p_a', 'pkg-a');
    const { approval: approvalB } = seedFindingAndApprovedPatch(
      tenantId,
      repoId,
      userId,
      'f_b',
      'p_b',
      'pkg-b',
    );

    // Seed Month M-1 remote_pr_opened operation with reserved M-1 reservation.
    rawData().prQuotaReservations[`p_a:${prevMonthIso}`] = {
      id: 'qres_prev_a',
      tenantId,
      patchId: 'p_a',
      periodStart: prevMonthIso,
      status: 'reserved',
      workerId: 'worker-prev',
      createdAt: prevMonthIso,
      expiresAt: new Date(Date.now() - 60_000).toISOString(), // expired but M5-retained
    };
    saveRaw();
    db.ensureDeliveryOperation({
      tenantId,
      patchId: 'p_a',
      branchName: 'patchversion/pkg-a-2.0.0',
      reservationId: 'qres_prev_a',
      periodStart: prevMonthIso,
    });
    db.acquireDeliveryOperationLease({ tenantId, patchId: 'p_a', workerId: 'worker-prev', leaseSeconds: 60 });
    db.transitionDeliveryOperation({
      tenantId,
      patchId: 'p_a',
      workerId: 'worker-prev',
      fromStatus: 'claimed',
      toStatus: 'remote_branch_ensured',
    });
    db.transitionDeliveryOperation({
      tenantId,
      patchId: 'p_a',
      workerId: 'worker-prev',
      fromStatus: 'remote_branch_ensured',
      toStatus: 'remote_pr_opened',
      githubPrNumber: 77,
      githubPrUrl: 'https://github.com/acme/app/pull/77',
      commitSha: 'sha_prev_a',
    });
    rawData().deliveryOperations['p_a'].leaseExpiresAt = new Date(Date.now() - 10_000).toISOString();
    saveRaw();

    // Month M is already 1/1 full via p_b.
    db.savePullRequest(tenantId, {
      repositoryId: repoId,
      findingId: 'f_b',
      patchId: 'p_b',
      approvalId: approvalB.id,
      githubPrNumber: 88,
      githubPrUrl: 'https://github.com/acme/app/pull/88',
      branchName: 'patchversion/pkg-b-2.0.0',
      commitSha: 'sha_b',
      isDraft: true,
      isSimulation: false,
    });
    expect(db.getMonthlyPullRequestCount(tenantId, currentMonth)).toBe(1);

    // Resume p_a in Month M -> must succeed without consuming Month M quota or creating Month M row.
    const prA = await orchestrator.deliverPullRequest(tenantId, 'p_a', userId);
    expect(prA.patchId).toBe('p_a');
    expect(prA.githubPrNumber).toBe(77);
    expect(prCreateCount).toBe(0);

    const aReservations = Object.values(rawData().prQuotaReservations).filter(r => r.patchId === 'p_a');
    expect(aReservations).toHaveLength(1);
    expect(aReservations[0].id).toBe('qres_prev_a');
    expect(aReservations[0].periodStart).toBe(prevMonthIso);
    expect(aReservations[0].status).toBe('committed');

    // Cross-month attribution: p_a counts in Month M-1, NOT Month M!
    expect(db.getMonthlyPullRequestCount(tenantId, prevMonth)).toBe(1);
    expect(db.getMonthlyPullRequestCount(tenantId, currentMonth)).toBe(1);
    expect(db.getMonthlyQuotaUsage(tenantId, prevMonth).used).toBe(1);
    expect(db.getMonthlyQuotaUsage(tenantId, currentMonth).used).toBe(1);
  });

  test('4. released prior-month reservation retry enforces Month M quota and atomically rebinds when available', async () => {
    seedFindingAndApprovedPatch(tenantId, repoId, userId, 'f_a', 'p_a', 'pkg-a');
    const { approval: approvalB } = seedFindingAndApprovedPatch(
      tenantId,
      repoId,
      userId,
      'f_b',
      'p_b',
      'pkg-b',
    );

    // Seed Month M-1 operation whose reservation was RELEASED.
    rawData().prQuotaReservations[`p_a:${prevMonthIso}`] = {
      id: 'qres_prev_released',
      tenantId,
      patchId: 'p_a',
      periodStart: prevMonthIso,
      status: 'released',
      workerId: 'worker-prev',
      createdAt: prevMonthIso,
      expiresAt: prevMonthIso,
    };
    saveRaw();
    db.ensureDeliveryOperation({
      tenantId,
      patchId: 'p_a',
      branchName: 'patchversion/pkg-a-2.0.0',
      reservationId: 'qres_prev_released',
      periodStart: prevMonthIso,
    });

    // Subcase A: Month M is FULL -> must reject with QuotaExceededError (cannot bypass via released row!).
    db.savePullRequest(tenantId, {
      repositoryId: repoId,
      findingId: 'f_b',
      patchId: 'p_b',
      approvalId: approvalB.id,
      githubPrNumber: 201,
      githubPrUrl: 'https://github.com/acme/app/pull/201',
      branchName: 'patchversion/pkg-b-2.0.0',
      commitSha: 'sha_b',
      isDraft: true,
      isSimulation: false,
    });
    expect(() => db.claimDelivery(tenantId, 'p_a', 'worker-a', 180)).toThrow(QuotaExceededError);
    await expect(orchestrator.deliverPullRequest(tenantId, 'p_a', userId)).rejects.toBeInstanceOf(
      QuotaExceededError,
    );
    expect(prCreateCount).toBe(0);

    // Subcase B: Remove p_b PR so Month M has capacity -> claim secures fresh Month M reservation & atomically rebinds op!
    delete (db as unknown as { data: { pullRequests: Record<string, unknown> } }).data.pullRequests[
      db.getPullRequestByFinding(tenantId, 'f_b')!.id
    ];
    saveRaw();

    const prA = await orchestrator.deliverPullRequest(tenantId, 'p_a', userId);
    expect(prA.patchId).toBe('p_a');
    const opAfter = db.getDeliveryOperation(tenantId, 'p_a')!;
    expect(opAfter.periodStart).toBe(currentMonthIso);
    expect(opAfter.reservationId).not.toBe('qres_prev_released');
    expect(db.getMonthlyPullRequestCount(tenantId, currentMonth)).toBe(1);
    expect(db.getMonthlyPullRequestCount(tenantId, prevMonth)).toBe(0);
  });

  test('5. missing, released-after-claim, foreign-tenant, foreign-patch, and orphaned committed reservations fail closed', async () => {
    seedFindingAndApprovedPatch(tenantId, repoId, userId, 'f_a', 'p_a', 'pkg-a');
    seedFindingAndApprovedPatch(tenantId, repoId, userId, 'f_b', 'p_b', 'pkg-b');
    seedFindingAndApprovedPatch(foreignTenantId, 'repo_foreign', 'usr_foreign', 'f_for', 'p_for', 'pkg-for');

    // Foreign tenant reservation on op -> fails closed with tenant_mismatch, foreign row untouched
    expect(db.claimDelivery(foreignTenantId, 'p_for', 'w-for', 180)).toBe(true);
    const foreignRes = Object.values(rawData().prQuotaReservations).find(r => r.patchId === 'p_for')!;
    db.ensureDeliveryOperation({
      tenantId,
      patchId: 'p_a',
      branchName: 'patchversion/pkg-a-2.0.0',
      reservationId: foreignRes.id,
      periodStart: currentMonthIso,
    });
    await expect(orchestrator.deliverPullRequest(tenantId, 'p_a', userId)).rejects.toMatchObject({
      name: 'DeliveryReservationInvariantError',
      reason: 'tenant_mismatch',
    });
    expect(rawData().prQuotaReservations[`p_for:${currentMonthIso}`].status).toBe('reserved');

    // Foreign patch reservation -> patch_mismatch
    expect(db.claimDelivery(tenantId, 'p_b', 'w-b', 180)).toBe(true);
    const patchBRes = Object.values(rawData().prQuotaReservations).find(r => r.patchId === 'p_b')!;
    rawData().deliveryOperations['p_a'].reservationId = patchBRes.id;
    saveRaw();
    await expect(orchestrator.deliverPullRequest(tenantId, 'p_a', userId)).rejects.toMatchObject({
      name: 'DeliveryReservationInvariantError',
      reason: 'patch_mismatch',
    });
    expect(rawData().prQuotaReservations[`p_b:${currentMonthIso}`].status).toBe('reserved');
    db.releaseDeliveryClaim(tenantId, 'p_b', 'released', 'w-b');

    // Missing reservation -> missing_reservation
    rawData().deliveryOperations['p_a'].reservationId = 'qres_nonexistent';
    saveRaw();
    await expect(orchestrator.deliverPullRequest(tenantId, 'p_a', userId)).rejects.toMatchObject({
      name: 'DeliveryReservationInvariantError',
      reason: 'missing_reservation',
    });

    // Orphaned committed reservation without PR -> operation_ownership_mismatch
    rawData().prQuotaReservations[`p_a:${currentMonthIso}`] = {
      id: 'qres_committed_orphan',
      tenantId,
      patchId: 'p_a',
      periodStart: currentMonthIso,
      status: 'committed',
      workerId: 'w-old',
      createdAt: currentMonthIso,
      expiresAt: currentMonthIso,
      committedAt: currentMonthIso,
    };
    rawData().deliveryOperations['p_a'].reservationId = 'qres_committed_orphan';
    saveRaw();
    await expect(orchestrator.deliverPullRequest(tenantId, 'p_a', userId)).rejects.toMatchObject({
      name: 'DeliveryReservationInvariantError',
      reason: 'operation_ownership_mismatch',
    });

    // Missing / released reservation AFTER claimDelivery returns true -> post-claim fails closed & releases claim!
    delete rawData().deliveryOperations['p_a'];
    delete rawData().prQuotaReservations[`p_a:${currentMonthIso}`];
    saveRaw();
    const origClaim = db.claimDelivery.bind(db);
    jest.spyOn(db, 'claimDelivery').mockImplementationOnce((tId, pId, wId, ttl) => {
      const ok = origClaim(tId, pId, wId, ttl);
      if (ok) {
        // Corrupt reservation to released immediately after claim
        rawData().prQuotaReservations[`${pId}:${currentMonthIso}`].status = 'released';
        saveRaw();
      }
      return ok;
    });
    await expect(orchestrator.deliverPullRequest(tenantId, 'p_a', userId)).rejects.toBeInstanceOf(
      DeliveryReservationInvariantError,
    );
    expect(prCreateCount).toBe(0);
    // Claim was cleanly released (not stranded!)
    expect(db.getDeliveryClaim(tenantId, 'p_a')?.status).toBe('released');
  });

  test('6. prior-month unlimited op vs released finite reservation & same-month unlimited-to-finite downgrade', async () => {
    seedFindingAndApprovedPatch(tenantId, repoId, userId, 'f_u_prev', 'p_u_prev', 'pkg-u-prev');
    seedFindingAndApprovedPatch(tenantId, repoId, userId, 'f_u_same', 'p_u_same', 'pkg-u-same');
    seedFindingAndApprovedPatch(tenantId, repoId, userId, 'f_unlinked_hist', 'p_unlinked_hist', 'pkg-uh');
    const { approval: approvalFull } = seedFindingAndApprovedPatch(
      tenantId,
      repoId,
      userId,
      'f_full',
      'p_full',
      'pkg-full',
    );

    // Create two unlimited-plan operations (zero reservation history), one stamped Month M-1 and one Month M.
    db.updateTenantPlan(tenantId, 'repository');
    db.ensureDeliveryOperation({
      tenantId,
      patchId: 'p_u_prev',
      branchName: 'patchversion/pkg-u-prev-2.0.0',
      periodStart: prevMonthIso,
    });
    db.ensureDeliveryOperation({
      tenantId,
      patchId: 'p_u_same',
      branchName: 'patchversion/pkg-u-same-2.0.0',
      periodStart: currentMonthIso,
    });
    // Also create a prior-month op with reservationId=undefined BUT a released reservation row in history.
    db.ensureDeliveryOperation({
      tenantId,
      patchId: 'p_unlinked_hist',
      branchName: 'patchversion/pkg-uh-2.0.0',
      periodStart: prevMonthIso,
    });
    rawData().prQuotaReservations[`p_unlinked_hist:${prevMonthIso}`] = {
      id: 'qres_uh_rel',
      tenantId,
      patchId: 'p_unlinked_hist',
      periodStart: prevMonthIso,
      status: 'released',
      workerId: 'w-prev',
      createdAt: prevMonthIso,
      expiresAt: prevMonthIso,
    };
    saveRaw();

    // Downgrade to finite developer plan (limit=1) and exhaust Month M quota with p_full.
    db.updateTenantPlan(tenantId, 'developer');
    db.savePullRequest(tenantId, {
      repositoryId: repoId,
      findingId: 'f_full',
      patchId: 'p_full',
      approvalId: approvalFull.id,
      githubPrNumber: 301,
      githubPrUrl: 'https://github.com/acme/app/pull/301',
      branchName: 'patchversion/pkg-full-2.0.0',
      commitSha: 'sha_full',
      isDraft: true,
      isSimulation: false,
    });

    // Same-month unlimited->finite downgrade: Month M quota IS enforced!
    await expect(orchestrator.deliverPullRequest(tenantId, 'p_u_same', userId)).rejects.toBeInstanceOf(
      QuotaExceededError,
    );

    // Unlinked prior-month op WITH released reservation history: Month M quota IS enforced!
    await expect(
      orchestrator.deliverPullRequest(tenantId, 'p_unlinked_hist', userId),
    ).rejects.toBeInstanceOf(QuotaExceededError);

    // Genuinely unlimited prior-month op (zero reservation history): succeeds & attributes to Month M-1!
    const prPrev = await orchestrator.deliverPullRequest(tenantId, 'p_u_prev', userId);
    expect(prPrev.patchId).toBe('p_u_prev');
    expect(db.getMonthlyPullRequestCount(tenantId, prevMonth)).toBe(1);
    expect(db.getMonthlyPullRequestCount(tenantId, currentMonth)).toBe(1);
  });

  test('7. Option 3A: terminal operations cannot acquire delivery claim or reservation & surface exact errors', async () => {
    seedFindingAndApprovedPatch(tenantId, repoId, userId, 'f_umr', 'p_umr', 'pkg-umr');
    seedFindingAndApprovedPatch(tenantId, repoId, userId, 'f_ft', 'p_ft', 'pkg-ft');

    expect(db.claimDelivery(tenantId, 'p_umr', 'w1', 180)).toBe(true);
    db.ensureDeliveryOperation({ tenantId, patchId: 'p_umr', branchName: 'patchversion/pkg-umr-2.0.0' });
    db.acquireDeliveryOperationLease({ tenantId, patchId: 'p_umr', workerId: 'w1', leaseSeconds: 60 });
    db.transitionDeliveryOperation({
      tenantId,
      patchId: 'p_umr',
      workerId: 'w1',
      fromStatus: 'claimed',
      toStatus: 'failed_needs_reconcile',
      githubRequestPhase: 'creating_pr',
    });
    db.transitionDeliveryOperation({
      tenantId,
      patchId: 'p_umr',
      workerId: 'w1',
      fromStatus: 'failed_needs_reconcile',
      toStatus: 'unresolved_manual_review',
    });
    db.releaseDeliveryClaim(tenantId, 'p_umr', 'released', 'w1');

    expect(db.claimDelivery(tenantId, 'p_umr', 'w2', 180)).toBe(false);
    await expect(orchestrator.deliverPullRequest(tenantId, 'p_umr', userId)).rejects.toThrow(
      /requires manual review; refusing automatic retry/i,
    );
    expect(db.getDeliveryClaim(tenantId, 'p_umr')?.status).toBe('released');

    // failed_terminal
    db.updateTenantPlan(tenantId, 'repository');
    expect(db.claimDelivery(tenantId, 'p_ft', 'w1', 180)).toBe(true);
    db.ensureDeliveryOperation({ tenantId, patchId: 'p_ft', branchName: 'patchversion/pkg-ft-2.0.0' });
    db.acquireDeliveryOperationLease({ tenantId, patchId: 'p_ft', workerId: 'w1', leaseSeconds: 60 });
    db.transitionDeliveryOperation({
      tenantId,
      patchId: 'p_ft',
      workerId: 'w1',
      fromStatus: 'claimed',
      toStatus: 'failed_terminal',
    });
    db.releaseDeliveryClaim(tenantId, 'p_ft', 'released', 'w1');

    expect(db.claimDelivery(tenantId, 'p_ft', 'w2', 180)).toBe(false);
    await expect(orchestrator.deliverPullRequest(tenantId, 'p_ft', userId)).rejects.toThrow(
      /is terminal; refusing retry/i,
    );
  });

  test('8. expired M5-retained reservation counts in original month only; expired non-retained swept across periods', () => {
    seedFindingAndApprovedPatch(tenantId, repoId, userId, 'f_m1', 'p_m1', 'pkg-m1');
    seedFindingAndApprovedPatch(tenantId, repoId, userId, 'f_m2', 'p_m2', 'pkg-m2');
    seedFindingAndApprovedPatch(tenantId, repoId, userId, 'f_cur', 'p_cur', 'pkg-cur');

    // Expired M5-retained reservation in Month M-1
    rawData().prQuotaReservations[`p_m1:${prevMonthIso}`] = {
      id: 'qres_m1_ret',
      tenantId,
      patchId: 'p_m1',
      periodStart: prevMonthIso,
      status: 'reserved',
      workerId: 'w1',
      createdAt: prevMonthIso,
      expiresAt: new Date(Date.now() - 120_000).toISOString(),
    };
    // Expired NON-retained reservation in Month M-1 (no delivery op)
    rawData().prQuotaReservations[`p_m2:${prevMonthIso}`] = {
      id: 'qres_m2_stale',
      tenantId,
      patchId: 'p_m2',
      periodStart: prevMonthIso,
      status: 'reserved',
      workerId: 'w1',
      createdAt: prevMonthIso,
      expiresAt: new Date(Date.now() - 120_000).toISOString(),
    };
    saveRaw();
    db.ensureDeliveryOperation({
      tenantId,
      patchId: 'p_m1',
      branchName: 'patchversion/pkg-m1-2.0.0',
      reservationId: 'qres_m1_ret',
      periodStart: prevMonthIso,
    });

    // Month M-1 sees held = 1 (p_m1 retained; p_m2 expired non-retained excluded).
    // Month M sees held = 0 -> p_cur can claim in Month M!
    expect(db.getMonthlyQuotaUsage(tenantId, prevMonth).held).toBe(1);
    expect(db.getMonthlyQuotaUsage(tenantId, currentMonth).held).toBe(0);

    expect(db.claimDelivery(tenantId, 'p_cur', 'w-cur', 180)).toBe(true);
    // Sweep cleaned up expired non-retained prior-month row, while preserving M5-retained row.
    expect(rawData().prQuotaReservations[`p_m2:${prevMonthIso}`].status).toBe('released');
    expect(rawData().prQuotaReservations[`p_m1:${prevMonthIso}`].status).toBe('reserved');
  });

  test('9a. mandatory delivery claim safeguard: takeover during commit aborts with 0 POSTs and never releases new worker state', async () => {
    seedFindingAndApprovedPatch(tenantId, repoId, userId, 'f_take', 'p_take', 'pkg-take');

    // Simulate worker-b taking over claim, reservation, and op lease while worker-a is committing branch.
    jest.spyOn(github, 'commitPatchToBranch').mockImplementationOnce(async () => {
      rawData().deliveryClaims['p_take'].expiresAt = new Date(Date.now() - 5_000).toISOString();
      rawData().deliveryOperations['p_take'].leaseExpiresAt = new Date(Date.now() - 5_000).toISOString();
      saveRaw();

      expect(db.claimDelivery(tenantId, 'p_take', 'worker-b', 300)).toBe(true);
      db.acquireDeliveryOperationLease({
        tenantId,
        patchId: 'p_take',
        workerId: 'worker-b',
        leaseSeconds: 300,
      });

      return { commitSha: 'commit_sha_stale_a', files: ['index.js'] } as never;
    });

    await expect(orchestrator.deliverPullRequest(tenantId, 'p_take', userId)).rejects.toThrow(
      /lease.*held by worker worker-b|already in progress/i,
    );

    // 1. Stale worker-a issued ZERO GitHub POSTs!
    expect(prCreateCount).toBe(0);

    // 2. Worker-b's active claim, reserved quota, and operation lease remain 100% intact!
    const claimAfter = db.getDeliveryClaim(tenantId, 'p_take');
    expect(claimAfter?.status).toBe('active');
    expect(claimAfter?.workerId).toBe('worker-b');

    const resAfter = Object.values(rawData().prQuotaReservations).find(r => r.patchId === 'p_take');
    expect(resAfter?.status).toBe('reserved');
    expect(resAfter?.workerId).toBe('worker-b');

    const opAfter = db.getDeliveryOperation(tenantId, 'p_take');
    expect(opAfter?.workerId).toBe('worker-b');
    expect(opAfter?.status).toBe('claimed');
    expect(opAfter?.githubRequestPhase).toBe('none');
  });

  test('9b. mandatory delivery claim safeguard: takeover right before GitHub POST triggers skip-release & 0 POSTs', async () => {
    seedFindingAndApprovedPatch(tenantId, repoId, userId, 'f_take2', 'p_take2', 'pkg-take2');

    const releaseSpy = jest.spyOn(db, 'releaseDeliveryClaim');
    const origTransition = db.transitionDeliveryOperation.bind(db);
    jest.spyOn(db, 'transitionDeliveryOperation').mockImplementationOnce((input) => {
      const updated = origTransition(input);
      // Immediately after remote_branch_ensured, simulate expiry + worker-b takeover right before beginCreatingPrPhase/POST!
      rawData().deliveryClaims['p_take2'].expiresAt = new Date(Date.now() - 5_000).toISOString();
      rawData().deliveryOperations['p_take2'].leaseExpiresAt = new Date(Date.now() - 5_000).toISOString();
      saveRaw();

      expect(db.claimDelivery(tenantId, 'p_take2', 'worker-b', 300)).toBe(true);
      db.acquireDeliveryOperationLease({
        tenantId,
        patchId: 'p_take2',
        workerId: 'worker-b',
        leaseSeconds: 300,
      });
      return updated;
    });

    await expect(orchestrator.deliverPullRequest(tenantId, 'p_take2', userId)).rejects.toThrow(
      /already in progress/i,
    );

    // 1. Stale worker-a issued ZERO GitHub POSTs and skipped releaseDeliveryClaim!
    expect(prCreateCount).toBe(0);
    expect(releaseSpy).not.toHaveBeenCalled();

    // 2. Worker-b's claim, reservation, and op remain intact (not mutated to creating_pr or released)!
    expect(db.getDeliveryClaim(tenantId, 'p_take2')?.status).toBe('active');
    expect(db.getDeliveryClaim(tenantId, 'p_take2')?.workerId).toBe('worker-b');
    const resAfter = Object.values(rawData().prQuotaReservations).find(r => r.patchId === 'p_take2');
    expect(resAfter?.status).toBe('reserved');
    expect(resAfter?.workerId).toBe('worker-b');
    const opAfter = db.getDeliveryOperation(tenantId, 'p_take2');
    expect(opAfter?.workerId).toBe('worker-b');
    expect(opAfter?.githubRequestPhase).toBe('committing');
  });

  test('10. stale worker whose delivery claim expired before GitHub POST aborts with 0 POSTs', async () => {
    seedFindingAndApprovedPatch(tenantId, repoId, userId, 'f_exp', 'p_exp', 'pkg-exp');

    // Expire delivery_claims right after beginCreatingPrPhase returns ok:true, immediately before createPullRequest!
    const origBegin = db.beginCreatingPrPhase.bind(db);
    jest.spyOn(db, 'beginCreatingPrPhase').mockImplementationOnce((input) => {
      const res = origBegin(input);
      if (res.ok) {
        rawData().deliveryClaims['p_exp'].expiresAt = new Date(Date.now() - 10_000).toISOString();
        saveRaw();
      }
      return res;
    });

    await expect(orchestrator.deliverPullRequest(tenantId, 'p_exp', userId)).rejects.toThrow(
      /Delivery claim lease expired/i,
    );
    expect(prCreateCount).toBe(0);
  });

  test('11. F1: strict worker-ownership fencing across active/completed claims & missing expectedWorkerId', async () => {
    seedFindingAndApprovedPatch(tenantId, repoId, userId, 'f_f1_act', 'p_f1_act', 'pkg-f1-act');
    seedFindingAndApprovedPatch(tenantId, repoId, userId, 'f_f1_done', 'p_f1_done', 'pkg-f1-done');

    // A. Worker A cannot release or modify Worker B's active claim or reservation;
    //    missing/blank expectedWorkerId also fails closed (cannot bypass fencing).
    expect(db.claimDelivery(tenantId, 'p_f1_act', 'worker-b', 300)).toBe(true);
    db.releaseDeliveryClaim(tenantId, 'p_f1_act', 'released', 'worker-a');
    db.releaseDeliveryClaim(tenantId, 'p_f1_act', 'released');
    db.releaseDeliveryClaim(tenantId, 'p_f1_act', 'released', '   ');
    expect(db.getDeliveryClaim(tenantId, 'p_f1_act')?.status).toBe('active');
    expect(db.getDeliveryClaim(tenantId, 'p_f1_act')?.workerId).toBe('worker-b');
    expect(rawData().prQuotaReservations[`p_f1_act:${currentMonthIso}`].status).toBe('reserved');

    // Release with actual owner succeeds so developer quota slot is freed for part B.
    db.releaseDeliveryClaim(tenantId, 'p_f1_act', 'released', 'worker-b');
    expect(db.getDeliveryClaim(tenantId, 'p_f1_act')?.status).toBe('released');
    expect(rawData().prQuotaReservations[`p_f1_act:${currentMonthIso}`].status).toBe('released');

    // B. Worker A stalls while Worker B takes over and completes delivery;
    //    Worker A entering finally (failure path) must NOT downgrade Worker B's completed claim.
    const orchB = new WorkflowOrchestrator(db, github, undefined, { workerId: 'worker-b' });
    let workerATriggered = false;
    jest.spyOn(github, 'commitPatchToBranch').mockImplementationOnce(async () => {
      workerATriggered = true;
      // Expire worker-a claim + op lease so worker-b takes over and completes the PR!
      rawData().deliveryClaims['p_f1_done'].expiresAt = new Date(Date.now() - 5_000).toISOString();
      rawData().deliveryOperations['p_f1_done'].leaseExpiresAt = new Date(Date.now() - 5_000).toISOString();
      saveRaw();
      const prB = await orchB.deliverPullRequest(tenantId, 'p_f1_done', userId);
      expect(prB.patchId).toBe('p_f1_done');
      // Worker A now throws a transient error and falls into finally with success = false.
      throw new Error('transient commit failure after worker-b already completed');
    });

    await expect(orchestrator.deliverPullRequest(tenantId, 'p_f1_done', userId)).rejects.toThrow(
      /transient commit failure/,
    );
    expect(workerATriggered).toBe(true);
    expect(prCreateCount).toBe(1);

    // Worker B's completed claim and committed reservation remain intact!
    expect(db.getDeliveryClaim(tenantId, 'p_f1_done')?.status).toBe('completed');
    expect(db.getDeliveryClaim(tenantId, 'p_f1_done')?.workerId).toBe('worker-b');
    expect(rawData().prQuotaReservations[`p_f1_done:${currentMonthIso}`].status).toBe('committed');

    // Direct store-level fencing: stale worker-a, original worker-b, and missing expectedWorkerId
    // can NEVER downgrade a completed claim or mutate its committed reservation.
    db.releaseDeliveryClaim(tenantId, 'p_f1_done', 'released', 'worker-a');
    db.releaseDeliveryClaim(tenantId, 'p_f1_done', 'released', 'worker-b');
    db.releaseDeliveryClaim(tenantId, 'p_f1_done', 'released');
    db.releaseDeliveryClaim(tenantId, 'p_f1_done', 'released', '');
    expect(db.getDeliveryClaim(tenantId, 'p_f1_done')?.status).toBe('completed');
    expect(db.getDeliveryClaim(tenantId, 'p_f1_done')?.workerId).toBe('worker-b');
    expect(rawData().prQuotaReservations[`p_f1_done:${currentMonthIso}`].status).toBe('committed');
  });

  test('12. F2: genuine JS-clock UTC rollover (23:59:59Z -> 00:00:01Z) succeeds & retains originating-month attribution', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      const octEnd = new Date('2026-10-31T23:59:59.500Z');
      const novStart = new Date('2026-11-01T00:00:01.000Z');
      const octMonth = new Date('2026-10-01T00:00:00.000Z');
      const novMonth = new Date('2026-11-01T00:00:00.000Z');
      jest.setSystemTime(octEnd);

      seedFindingAndApprovedPatch(tenantId, repoId, userId, 'f_roll_oct', 'p_roll_oct', 'pkg-roll-oct');
      seedFindingAndApprovedPatch(tenantId, repoId, userId, 'f_roll_nov', 'p_roll_nov', 'pkg-roll-nov');

      // Advance system clock across UTC midnight immediately after claimDelivery commits!
      const origClaim = db.claimDelivery.bind(db);
      jest.spyOn(db, 'claimDelivery').mockImplementationOnce((tId, pId, wId, ttl) => {
        const ok = origClaim(tId, pId, wId, ttl);
        jest.setSystemTime(novStart);
        return ok;
      });

      const prOct = await orchestrator.deliverPullRequest(tenantId, 'p_roll_oct', userId);
      expect(prOct.patchId).toBe('p_roll_oct');

      // Originating October reservation linked by ensureDeliveryOperation; zero November reservation created.
      const octOp = db.getDeliveryOperation(tenantId, 'p_roll_oct')!;
      expect(octOp.periodStart).toBe('2026-10-01T00:00:00.000Z');
      const patchRes = Object.values(rawData().prQuotaReservations).filter(r => r.patchId === 'p_roll_oct');
      expect(patchRes).toHaveLength(1);
      expect(patchRes[0].periodStart).toBe('2026-10-01T00:00:00.000Z');
      expect(patchRes[0].status).toBe('committed');

      // Strict UTC month isolation: October used=1, November used=0!
      expect(db.getMonthlyQuotaUsage(tenantId, octMonth).used).toBe(1);
      expect(db.getMonthlyQuotaUsage(tenantId, novMonth).used).toBe(0);

      // Because November quota is still 0/1, a new November PR succeeds cleanly.
      const prNov = await orchestrator.deliverPullRequest(tenantId, 'p_roll_nov', userId);
      expect(prNov.patchId).toBe('p_roll_nov');
      expect(db.getMonthlyQuotaUsage(tenantId, novMonth).used).toBe(1);
    } finally {
      jest.useRealTimers();
    }
  });

  test('13. F3: expired claim with live op lease & sibling live op lease refuse without mutating state', () => {
    seedFindingAndApprovedPatch(tenantId, repoId, userId, 'f_f3_live', 'p_f3_a', 'pkg-f3-a');
    const diffB = createTwoFilesPatch('a/index.js', 'b/index.js', 'old\n', 'new_sib\n');
    const patchB = db.savePatch(tenantId, 'f_f3_live', diffB, 'p_f3_b');
    db.saveValidation(tenantId, patchB.id, { status: 'passed', executionLogs: 'ok', durationMs: 10 });
    db.approvePatch(tenantId, patchB.id, userId, patchB.diffHash);

    expect(db.claimDelivery(tenantId, 'p_f3_a', 'worker-a', 180)).toBe(true);
    db.ensureDeliveryOperation({ tenantId, patchId: 'p_f3_a', branchName: 'patchversion/pkg-f3-a-2.0.0' });
    db.acquireDeliveryOperationLease({
      tenantId,
      patchId: 'p_f3_a',
      workerId: 'worker-a',
      leaseSeconds: 300,
    });

    // Expire delivery_claims while delivery_operations lease remains live.
    rawData().deliveryClaims['p_f3_a'].expiresAt = new Date(Date.now() - 10_000).toISOString();
    saveRaw();

    const beforeSnapshot = JSON.stringify({
      deliveryClaims: rawData().deliveryClaims,
      prQuotaReservations: rawData().prQuotaReservations,
      deliveryOperations: rawData().deliveryOperations,
    });

    // Probing same patch and sibling patch must both return false WITHOUT mutating Worker A's claim!
    expect(db.claimDelivery(tenantId, 'p_f3_a', 'worker-b', 180)).toBe(false);
    expect(db.claimDelivery(tenantId, patchB.id, 'worker-b', 180)).toBe(false);

    expect(db.getDeliveryClaim(tenantId, 'p_f3_a')?.status).toBe('active');
    expect(db.getDeliveryClaim(tenantId, 'p_f3_a')?.workerId).toBe('worker-a');
    expect(
      JSON.stringify({
        deliveryClaims: rawData().deliveryClaims,
        prQuotaReservations: rawData().prQuotaReservations,
        deliveryOperations: rawData().deliveryOperations,
      }),
    ).toBe(beforeSnapshot);
  });

  test('14. F3: rejected claims (QuotaExceeded, invariant error, save failure) leave all state & object properties untouched', () => {
    seedFindingAndApprovedPatch(tenantId, repoId, userId, 'f_f3_q1', 'p_f3_q1', 'pkg-f3-q1');
    seedFindingAndApprovedPatch(tenantId, repoId, userId, 'f_f3_q2', 'p_f3_q2', 'pkg-f3-q2');
    seedFindingAndApprovedPatch(tenantId, repoId, userId, 'f_f3_q3', 'p_f3_q3', 'pkg-f3-q3');

    // Fill developer quota (limit = 1) with an active claim/reservation on p_f3_q1,
    // and plant an expired active claim + expired non-retained reservation on p_f3_q2.
    expect(db.claimDelivery(tenantId, 'p_f3_q1', 'w1', 300)).toBe(true);
    rawData().deliveryClaims['p_f3_q2'] = {
      id: 'claim_exp_q2',
      tenantId,
      patchId: 'p_f3_q2',
      findingId: 'f_f3_q2',
      workerId: 'w_stale',
      claimedAt: prevMonthIso,
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
      status: 'active',
    };
    rawData().prQuotaReservations[`p_f3_q2:${prevMonthIso}`] = {
      id: 'qres_exp_q2',
      tenantId,
      patchId: 'p_f3_q2',
      periodStart: prevMonthIso,
      status: 'reserved',
      workerId: 'w_stale',
      createdAt: prevMonthIso,
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    };
    saveRaw();

    // A. QuotaExceededError must roll back all staged sweeps & mutations.
    const beforeQuotaErr = JSON.stringify({
      deliveryClaims: rawData().deliveryClaims,
      prQuotaReservations: rawData().prQuotaReservations,
      deliveryOperations: rawData().deliveryOperations,
    });
    expect(() => db.claimDelivery(tenantId, 'p_f3_q2', 'w2', 180)).toThrow(QuotaExceededError);
    expect(
      JSON.stringify({
        deliveryClaims: rawData().deliveryClaims,
        prQuotaReservations: rawData().prQuotaReservations,
        deliveryOperations: rawData().deliveryOperations,
      }),
    ).toBe(beforeQuotaErr);
    expect(rawData().deliveryClaims['p_f3_q2'].status).toBe('active');
    expect(rawData().prQuotaReservations[`p_f3_q2:${prevMonthIso}`].status).toBe('reserved');

    // B. DeliveryReservationInvariantError must roll back all staged mutations.
    db.ensureDeliveryOperation({
      tenantId,
      patchId: 'p_f3_q3',
      branchName: 'patchversion/pkg-f3-q3-2.0.0',
      reservationId: 'qres_missing_f3',
      periodStart: currentMonthIso,
    });
    const beforeInvErr = JSON.stringify({
      deliveryClaims: rawData().deliveryClaims,
      prQuotaReservations: rawData().prQuotaReservations,
      deliveryOperations: rawData().deliveryOperations,
    });
    expect(() => db.claimDelivery(tenantId, 'p_f3_q3', 'w3', 180)).toThrow(
      DeliveryReservationInvariantError,
    );
    expect(
      JSON.stringify({
        deliveryClaims: rawData().deliveryClaims,
        prQuotaReservations: rawData().prQuotaReservations,
        deliveryOperations: rawData().deliveryOperations,
      }),
    ).toBe(beforeInvErr);

    // C. Persistence / save() failure must restore original maps and every mutated object property
    //    (including reservation workerId/expiresAt and operation reservationId/periodStart/updatedAt).
    db.releaseDeliveryClaim(tenantId, 'p_f3_q1', 'released', 'w1');
    db.ensureDeliveryOperation({
      tenantId,
      patchId: 'p_f3_q2',
      branchName: 'patchversion/pkg-f3-q2-2.0.0',
      reservationId: 'qres_exp_q2',
      periodStart: prevMonthIso,
    });
    // Mark reservation released so claimDelivery attempts to rebind ownOp.reservationId & periodStart!
    rawData().prQuotaReservations[`p_f3_q2:${prevMonthIso}`].status = 'released';
    saveRaw();

    const beforeSaveErr = JSON.stringify({
      deliveryClaims: rawData().deliveryClaims,
      prQuotaReservations: rawData().prQuotaReservations,
      deliveryOperations: rawData().deliveryOperations,
    });
    const saveSpy = jest
      .spyOn(db as unknown as { save: () => void }, 'save')
      .mockImplementationOnce(() => {
        throw new Error('simulated ENOSPC persistence failure');
      });

    expect(() => db.claimDelivery(tenantId, 'p_f3_q2', 'w_save_fail', 300)).toThrow(
      /simulated ENOSPC persistence failure/,
    );
    saveSpy.mockRestore();

    expect(
      JSON.stringify({
        deliveryClaims: rawData().deliveryClaims,
        prQuotaReservations: rawData().prQuotaReservations,
        deliveryOperations: rawData().deliveryOperations,
      }),
    ).toBe(beforeSaveErr);
    expect(rawData().deliveryClaims['p_f3_q2'].workerId).toBe('w_stale');
    expect(rawData().deliveryOperations['p_f3_q2'].reservationId).toBe('qres_exp_q2');
    expect(rawData().deliveryOperations['p_f3_q2'].periodStart).toBe(prevMonthIso);
  });
});
