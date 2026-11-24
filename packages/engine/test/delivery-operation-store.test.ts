import fs from 'fs';
import path from 'path';
import os from 'os';
import { createTwoFilesPatch } from 'diff';
import { PatchversionDatabase } from '../src/db/database';
import { QuotaExceededError } from '../src/billing/quota';
import {
  DeliveryOperationConflictError,
  DeliveryOperationLeaseError,
  DeliveryOperationTransitionError,
  assertValidDeliveryOperationTransition,
  deliveryOperationIdempotencyKey,
  isDeliveryOperationRecoverable,
  isTerminalDeliveryOperationStatus,
  isValidDeliveryOperationTransition,
} from '../src/db/delivery-operation';

describe('delivery-operation state machine helpers', () => {
  test('idempotency key is stable and tenant/patch scoped', () => {
    expect(deliveryOperationIdempotencyKey('ten_a', 'patch_1')).toBe(
      'tenant:ten_a:patch:patch_1:delivery',
    );
  });

  test('allowed and rejected transitions match approved machine', () => {
    expect(isValidDeliveryOperationTransition('claimed', 'remote_branch_ensured')).toBe(true);
    expect(isValidDeliveryOperationTransition('remote_pr_opened', 'local_persisted')).toBe(true);
    expect(isValidDeliveryOperationTransition('failed_needs_reconcile', 'unresolved_manual_review')).toBe(
      true,
    );
    expect(isValidDeliveryOperationTransition('local_persisted', 'claimed')).toBe(false);
    expect(isValidDeliveryOperationTransition('claimed', 'local_persisted')).toBe(false);
    expect(() =>
      assertValidDeliveryOperationTransition('failed_terminal', 'claimed'),
    ).toThrow(DeliveryOperationTransitionError);
    expect(isDeliveryOperationRecoverable('failed_needs_reconcile')).toBe(true);
    expect(isDeliveryOperationRecoverable('unresolved_manual_review')).toBe(false);
  });
});

describe('delivery operation JSON store (S5.1)', () => {
  let tmpDir: string;
  let db: PatchversionDatabase;

  const tenantId = 'ten_dop';
  const tenantB = 'ten_dop_b';
  const userId = 'usr_dop';
  const repoId = 'repo_dop';
  const findingId = 'finding_dop';
  const findingIdB = 'finding_dop_b';
  const patchA = 'patch_dop_a';
  const patchB = 'patch_dop_b';
  const patchC = 'patch_dop_c';

  function seedFinding(id: string, packageName: string) {
    const change = {
      id: `change_${id}`,
      packageName,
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
    db.saveFinding(tenantId, repoId, {
      id,
      packageName,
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

  function seedPatch(finding: string, patchId: string, content: string) {
    const diff = createTwoFilesPatch('a/index.js', 'b/index.js', 'old\n', content);
    return db.savePatch(tenantId, finding, diff, undefined, patchId);
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dop-s51-'));
    db = new PatchversionDatabase(tmpDir);
    db.createTenant('Dop', tenantId);
    db.createTenant('Dop B', tenantB);
    db.updateTenantPlan(tenantId, 'developer');
    db.createUser(tenantId, 'd@example.com', 'owner', 'd-user', undefined, userId);
    const inst = db.saveInstallation(tenantId, 1, 'acme');
    db.saveRepository(tenantId, inst.id, {
      id: repoId,
      githubRepoId: 1,
      fullName: 'acme/app',
      owner: 'acme',
      name: 'app',
      defaultBranch: 'main',
      isPrivate: false,
      isDemo: true,
    });
    seedFinding(findingId, 'pkg-a');
    seedFinding(findingIdB, 'pkg-b');
    seedPatch(findingId, patchA, 'a\n');
    seedPatch(findingId, patchB, 'b\n');
    seedPatch(findingIdB, patchC, 'c\n');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('ensure creates once; second call returns same operation (idempotent)', () => {
    const first = db.ensureDeliveryOperation({
      tenantId,
      patchId: patchA,
      branchName: 'patchversion/pkg-a-2.0.0',
      workerId: 'w1',
      leaseSeconds: 60,
    });
    expect(first.status).toBe('claimed');
    expect(first.idempotencyKey).toBe(deliveryOperationIdempotencyKey(tenantId, patchA));
    expect(first.findingId).toBe(findingId);
    expect(first.branchName).toBe('patchversion/pkg-a-2.0.0');

    const second = db.ensureDeliveryOperation({
      tenantId,
      patchId: patchA,
      branchName: 'other-branch-ignored',
    });
    expect(second.id).toBe(first.id);
    expect(second.branchName).toBe(first.branchName);
  });

  test('tenant isolation: other tenant cannot read or ensure foreign patch op', () => {
    db.ensureDeliveryOperation({
      tenantId,
      patchId: patchA,
      branchName: 'patchversion/pkg-a-2.0.0',
    });
    expect(db.getDeliveryOperation(tenantB, patchA)).toBeNull();
    expect(() =>
      db.ensureDeliveryOperation({
        tenantId: tenantB,
        patchId: patchA,
        branchName: 'x',
      }),
    ).toThrow(/not found/);
  });

  test('finding exclusivity: sibling patch cannot create second non-terminal op', () => {
    db.ensureDeliveryOperation({
      tenantId,
      patchId: patchA,
      branchName: 'patchversion/pkg-a-2.0.0',
    });
    expect(() =>
      db.ensureDeliveryOperation({
        tenantId,
        patchId: patchB,
        branchName: 'patchversion/pkg-a-2.0.0-b',
      }),
    ).toThrow(DeliveryOperationConflictError);

    // Different finding is allowed.
    const other = db.ensureDeliveryOperation({
      tenantId,
      patchId: patchC,
      branchName: 'patchversion/pkg-b-2.0.0',
    });
    expect(other.findingId).toBe(findingIdB);
  });

  test('lease exclusivity and expiry reacquisition', () => {
    db.ensureDeliveryOperation({
      tenantId,
      patchId: patchA,
      branchName: 'patchversion/pkg-a-2.0.0',
    });
    const held = db.acquireDeliveryOperationLease({
      tenantId,
      patchId: patchA,
      workerId: 'w1',
      leaseSeconds: 120,
    });
    expect(held.workerId).toBe('w1');

    expect(() =>
      db.acquireDeliveryOperationLease({
        tenantId,
        patchId: patchA,
        workerId: 'w2',
        leaseSeconds: 120,
      }),
    ).toThrow(DeliveryOperationLeaseError);

    // Same worker can renew.
    const renewed = db.acquireDeliveryOperationLease({
      tenantId,
      patchId: patchA,
      workerId: 'w1',
      leaseSeconds: 120,
    });
    expect(renewed.workerId).toBe('w1');

    // Expire lease then other worker acquires.
    const ops = (db as unknown as { data: { deliveryOperations: Record<string, { leaseExpiresAt: string }> } })
      .data.deliveryOperations;
    ops[patchA].leaseExpiresAt = new Date(Date.now() - 1000).toISOString();
    const taken = db.acquireDeliveryOperationLease({
      tenantId,
      patchId: patchA,
      workerId: 'w2',
      leaseSeconds: 60,
    });
    expect(taken.workerId).toBe('w2');
  });

  test('transition validation and lease requirement', () => {
    db.ensureDeliveryOperation({
      tenantId,
      patchId: patchA,
      branchName: 'patchversion/pkg-a-2.0.0',
    });
    db.acquireDeliveryOperationLease({
      tenantId,
      patchId: patchA,
      workerId: 'w1',
      leaseSeconds: 120,
    });

    expect(() =>
      db.transitionDeliveryOperation({
        tenantId,
        patchId: patchA,
        workerId: 'w1',
        fromStatus: 'claimed',
        toStatus: 'local_persisted',
      }),
    ).toThrow(DeliveryOperationTransitionError);

    const branched = db.transitionDeliveryOperation({
      tenantId,
      patchId: patchA,
      workerId: 'w1',
      fromStatus: 'claimed',
      toStatus: 'remote_branch_ensured',
      expectedCommitSha: 'abc123',
      githubRequestPhase: 'committing',
    });
    expect(branched.status).toBe('remote_branch_ensured');
    expect(branched.expectedCommitSha).toBe('abc123');

    expect(() =>
      db.transitionDeliveryOperation({
        tenantId,
        patchId: patchA,
        workerId: 'w2',
        fromStatus: 'remote_branch_ensured',
        toStatus: 'remote_pr_opened',
      }),
    ).toThrow(DeliveryOperationLeaseError);
  });

  test('recoverable op retains reservation after claim release / claim TTL recovery', () => {
    expect(db.claimDelivery(tenantId, patchA, 'w1', 120)).toBe(true);
    const claim = db.getDeliveryClaim(tenantId, patchA)!;
    expect(claim.status).toBe('active');

    const op = db.ensureDeliveryOperation({
      tenantId,
      patchId: patchA,
      branchName: 'patchversion/pkg-a-2.0.0',
      workerId: 'w1',
      leaseSeconds: 300,
    });
    expect(op.reservationId).toBeTruthy();

    const before = Object.values(
      (db as unknown as { data: { prQuotaReservations: Record<string, { expiresAt: string; status: string; patchId: string }> } })
        .data.prQuotaReservations,
    ).find((r) => r.patchId === patchA)!;
    expect(before.status).toBe('reserved');
    const beforeExpiry = new Date(before.expiresAt).getTime();

    db.acquireDeliveryOperationLease({
      tenantId,
      patchId: patchA,
      workerId: 'w1',
      leaseSeconds: 600,
      reservationExtendSeconds: 600,
    });
    const afterLease = Object.values(
      (db as unknown as { data: { prQuotaReservations: Record<string, { expiresAt: string; status: string; patchId: string }> } })
        .data.prQuotaReservations,
    ).find((r) => r.patchId === patchA)!;
    expect(afterLease.status).toBe('reserved');
    expect(new Date(afterLease.expiresAt).getTime()).toBeGreaterThanOrEqual(beforeExpiry);

    // Claim release must not free quota while op is recoverable.
    db.releaseDeliveryClaim(tenantId, patchA, 'released', 'w1');
    const afterRelease = Object.values(
      (db as unknown as { data: { prQuotaReservations: Record<string, { status: string; patchId: string }> } })
        .data.prQuotaReservations,
    ).find((r) => r.patchId === patchA)!;
    expect(afterRelease.status).toBe('reserved');

    // Expired claim recovery on another finding must not free recoverable patchA reservation.
    const claims = (db as unknown as { data: { deliveryClaims: Record<string, { status: string; expiresAt: string }> } })
      .data.deliveryClaims;
    // Re-claim path: set patchA claim expired active again for recovery path in claimDelivery(patchC)
    claims[patchA] = {
      ...(claims[patchA] as object),
      status: 'active',
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    } as never;

    // claimDelivery on different finding triggers tenant-wide expired recovery for finding... 
    // Actually expired recovery is finding-scoped. Use same finding by claiming after expire on patchA via ensure path.
    // Directly invoke claimDelivery on patchA after expiry — returns true or false; should not release reservation.
    db.claimDelivery(tenantId, patchA, 'w3', 120);
    const stillHeld = Object.values(
      (db as unknown as { data: { prQuotaReservations: Record<string, { status: string; patchId: string }> } })
        .data.prQuotaReservations,
    ).find((r) => r.patchId === patchA)!;
    expect(stillHeld.status).toBe('reserved');
  });

  test('invalid fromStatus is rejected (optimistic concurrency)', () => {
    db.ensureDeliveryOperation({
      tenantId,
      patchId: patchA,
      branchName: 'patchversion/pkg-a-2.0.0',
    });
    db.acquireDeliveryOperationLease({
      tenantId,
      patchId: patchA,
      workerId: 'w1',
      leaseSeconds: 60,
    });
    expect(() =>
      db.transitionDeliveryOperation({
        tenantId,
        patchId: patchA,
        workerId: 'w1',
        fromStatus: 'remote_pr_opened',
        toStatus: 'local_persisted',
      }),
    ).toThrow(DeliveryOperationTransitionError);
  });

  test('M4: terminal release refuses when creating_pr or githubPrNumber set', () => {
    expect(db.claimDelivery(tenantId, patchA, 'w1', 180)).toBe(true);
    db.ensureDeliveryOperation({
      tenantId,
      patchId: patchA,
      branchName: 'patchversion/pkg-a-2.0.0',
    });
    db.acquireDeliveryOperationLease({
      tenantId,
      patchId: patchA,
      workerId: 'w1',
      leaseSeconds: 60,
    });
    db.transitionDeliveryOperation({
      tenantId,
      patchId: patchA,
      workerId: 'w1',
      fromStatus: 'claimed',
      toStatus: 'failed_terminal',
      githubRequestPhase: 'creating_pr',
    });
    expect(() => db.releaseQuotaForFailedTerminalOperation(tenantId, patchA)).toThrow(
      /creating_pr|unproven/i,
    );
    const held = Object.values(
      (db as unknown as { data: { prQuotaReservations: Record<string, { status: string; patchId: string }> } })
        .data.prQuotaReservations,
    ).find((r) => r.patchId === patchA)!;
    expect(held.status).toBe('reserved');
  });

  test('M4: terminal release refuses when githubPrNumber is set', () => {
    expect(db.claimDelivery(tenantId, patchA, 'w1', 180)).toBe(true);
    db.ensureDeliveryOperation({
      tenantId,
      patchId: patchA,
      branchName: 'patchversion/pkg-a-2.0.0',
    });
    db.acquireDeliveryOperationLease({
      tenantId,
      patchId: patchA,
      workerId: 'w1',
      leaseSeconds: 60,
    });
    db.transitionDeliveryOperation({
      tenantId,
      patchId: patchA,
      workerId: 'w1',
      fromStatus: 'claimed',
      toStatus: 'failed_terminal',
      githubPrNumber: 99,
      githubPrUrl: 'https://github.com/acme/app/pull/99',
      githubRequestPhase: 'none',
    });
    expect(() => db.releaseQuotaForFailedTerminalOperation(tenantId, patchA)).toThrow(
      /GitHub PR number/i,
    );
  });

  test('M5: period sweep retains expired reservation linked to unresolved_manual_review', () => {
    expect(db.claimDelivery(tenantId, patchA, 'w1', 180)).toBe(true);
    db.ensureDeliveryOperation({
      tenantId,
      patchId: patchA,
      branchName: 'patchversion/pkg-a-2.0.0',
    });
    db.acquireDeliveryOperationLease({
      tenantId,
      patchId: patchA,
      workerId: 'w1',
      leaseSeconds: 60,
    });
    db.transitionDeliveryOperation({
      tenantId,
      patchId: patchA,
      workerId: 'w1',
      fromStatus: 'claimed',
      toStatus: 'failed_needs_reconcile',
    });
    db.transitionDeliveryOperation({
      tenantId,
      patchId: patchA,
      workerId: 'w1',
      fromStatus: 'failed_needs_reconcile',
      toStatus: 'unresolved_manual_review',
    });
    db.releaseDeliveryClaim(tenantId, patchA, 'released', 'w1');
    const storeData = db as unknown as {
      data: {
        prQuotaReservations: Record<string, { status: string; patchId: string; expiresAt: string }>;
        deliveryOperations: Record<string, { leaseExpiresAt?: string }>;
      };
    };
    const row = Object.values(storeData.data.prQuotaReservations).find((r) => r.patchId === patchA)!;
    row.expiresAt = new Date(Date.now() - 60_000).toISOString();
    storeData.data.deliveryOperations[patchA].leaseExpiresAt = new Date(Date.now() - 1000).toISOString();

    // Option 3A: terminal op cannot be claimed again; other-patch claim triggers period sweep
    // and enforces quota because expired M5-retained reservation still counts toward held.
    expect(db.claimDelivery(tenantId, patchA, 'w2', 180)).toBe(false);
    expect(() => db.claimDelivery(tenantId, patchB, 'w2', 180)).toThrow(QuotaExceededError);
    expect(row.status).toBe('reserved');
  });

  function expireReservationAndLease(patchId: string) {
    const storeData = db as unknown as {
      data: {
        prQuotaReservations: Record<string, { status: string; patchId: string; expiresAt: string }>;
        deliveryOperations: Record<string, { leaseExpiresAt?: string }>;
      };
    };
    const row = Object.values(storeData.data.prQuotaReservations).find((r) => r.patchId === patchId)!;
    row.expiresAt = new Date(Date.now() - 60_000).toISOString();
    storeData.data.deliveryOperations[patchId].leaseExpiresAt = new Date(Date.now() - 1000).toISOString();
    return row;
  }

  test('M5: period sweep retains failed_terminal + creating_pr', () => {
    expect(db.claimDelivery(tenantId, patchA, 'w1', 180)).toBe(true);
    db.ensureDeliveryOperation({
      tenantId,
      patchId: patchA,
      branchName: 'patchversion/pkg-a-2.0.0',
    });
    db.acquireDeliveryOperationLease({
      tenantId,
      patchId: patchA,
      workerId: 'w1',
      leaseSeconds: 60,
    });
    db.transitionDeliveryOperation({
      tenantId,
      patchId: patchA,
      workerId: 'w1',
      fromStatus: 'claimed',
      toStatus: 'failed_terminal',
      githubRequestPhase: 'creating_pr',
    });
    db.releaseDeliveryClaim(tenantId, patchA, 'released', 'w1');
    const row = expireReservationAndLease(patchA);
    expect(db.claimDelivery(tenantId, patchA, 'w2', 180)).toBe(false);
    expect(() => db.claimDelivery(tenantId, patchB, 'w2', 180)).toThrow(QuotaExceededError);
    expect(row.status).toBe('reserved');
  });

  test('M5: period sweep retains failed_terminal + githubPrNumber', () => {
    expect(db.claimDelivery(tenantId, patchA, 'w1', 180)).toBe(true);
    db.ensureDeliveryOperation({
      tenantId,
      patchId: patchA,
      branchName: 'patchversion/pkg-a-2.0.0',
    });
    db.acquireDeliveryOperationLease({
      tenantId,
      patchId: patchA,
      workerId: 'w1',
      leaseSeconds: 60,
    });
    db.transitionDeliveryOperation({
      tenantId,
      patchId: patchA,
      workerId: 'w1',
      fromStatus: 'claimed',
      toStatus: 'failed_terminal',
      githubPrNumber: 42,
      githubPrUrl: 'https://github.com/acme/app/pull/42',
    });
    db.releaseDeliveryClaim(tenantId, patchA, 'released', 'w1');
    const row = expireReservationAndLease(patchA);
    expect(db.claimDelivery(tenantId, patchA, 'w2', 180)).toBe(false);
    expect(() => db.claimDelivery(tenantId, patchB, 'w2', 180)).toThrow(QuotaExceededError);
    expect(row.status).toBe('reserved');
  });

  test('M5: period sweep retains failed_terminal + inconclusive', () => {
    expect(db.claimDelivery(tenantId, patchA, 'w1', 180)).toBe(true);
    db.ensureDeliveryOperation({
      tenantId,
      patchId: patchA,
      branchName: 'patchversion/pkg-a-2.0.0',
    });
    db.acquireDeliveryOperationLease({
      tenantId,
      patchId: patchA,
      workerId: 'w1',
      leaseSeconds: 60,
    });
    db.transitionDeliveryOperation({
      tenantId,
      patchId: patchA,
      workerId: 'w1',
      fromStatus: 'claimed',
      toStatus: 'failed_terminal',
      reconcileStatus: 'inconclusive',
    });
    db.releaseDeliveryClaim(tenantId, patchA, 'released', 'w1');
    const row = expireReservationAndLease(patchA);
    expect(db.claimDelivery(tenantId, patchA, 'w2', 180)).toBe(false);
    expect(() => db.claimDelivery(tenantId, patchB, 'w2', 180)).toThrow(QuotaExceededError);
    expect(row.status).toBe('reserved');
  });

  test('M5: period sweep releases unambiguous failed_terminal', () => {
    expect(db.claimDelivery(tenantId, patchA, 'w1', 180)).toBe(true);
    db.ensureDeliveryOperation({
      tenantId,
      patchId: patchA,
      branchName: 'patchversion/pkg-a-2.0.0',
    });
    db.acquireDeliveryOperationLease({
      tenantId,
      patchId: patchA,
      workerId: 'w1',
      leaseSeconds: 60,
    });
    db.transitionDeliveryOperation({
      tenantId,
      patchId: patchA,
      workerId: 'w1',
      fromStatus: 'claimed',
      toStatus: 'failed_terminal',
      githubRequestPhase: 'none',
      reconcileStatus: 'none',
    });
    db.releaseDeliveryClaim(tenantId, patchA, 'released', 'w1');
    const row = expireReservationAndLease(patchA);
    expect(db.claimDelivery(tenantId, patchA, 'w2', 180)).toBe(false);
    // Other-patch claim triggers period sweep, releasing unambiguous failed_terminal reservation.
    expect(db.claimDelivery(tenantId, patchB, 'w2', 180)).toBe(true);
    expect(row.status).toBe('released');
  });

  test('M5: claim release retains quota for failed_terminal + creating_pr', () => {
    expect(db.claimDelivery(tenantId, patchA, 'w1', 180)).toBe(true);
    db.ensureDeliveryOperation({
      tenantId,
      patchId: patchA,
      branchName: 'patchversion/pkg-a-2.0.0',
    });
    db.acquireDeliveryOperationLease({
      tenantId,
      patchId: patchA,
      workerId: 'w1',
      leaseSeconds: 60,
    });
    db.transitionDeliveryOperation({
      tenantId,
      patchId: patchA,
      workerId: 'w1',
      fromStatus: 'claimed',
      toStatus: 'failed_terminal',
      githubRequestPhase: 'creating_pr',
    });
    db.releaseDeliveryClaim(tenantId, patchA, 'released', 'w1');
    const held = Object.values(
      (db as unknown as { data: { prQuotaReservations: Record<string, { status: string; patchId: string }> } })
        .data.prQuotaReservations,
    ).find((r) => r.patchId === patchA)!;
    expect(held.status).toBe('reserved');
  });

  test('M4: terminal release refuses inconclusive reconcile', () => {
    expect(db.claimDelivery(tenantId, patchA, 'w1', 180)).toBe(true);
    db.ensureDeliveryOperation({
      tenantId,
      patchId: patchA,
      branchName: 'patchversion/pkg-a-2.0.0',
    });
    db.acquireDeliveryOperationLease({
      tenantId,
      patchId: patchA,
      workerId: 'w1',
      leaseSeconds: 60,
    });
    db.transitionDeliveryOperation({
      tenantId,
      patchId: patchA,
      workerId: 'w1',
      fromStatus: 'claimed',
      toStatus: 'failed_terminal',
      reconcileStatus: 'inconclusive',
    });
    expect(() => db.releaseQuotaForFailedTerminalOperation(tenantId, patchA)).toThrow(
      /inconclusive|unproven/i,
    );
  });

  test('H2: beginCreatingPrPhase CAS — only one winner', () => {
    expect(db.claimDelivery(tenantId, patchA, 'w1', 180)).toBe(true);
    db.ensureDeliveryOperation({
      tenantId,
      patchId: patchA,
      branchName: 'patchversion/pkg-a-2.0.0',
    });
    db.acquireDeliveryOperationLease({
      tenantId,
      patchId: patchA,
      workerId: 'w1',
      leaseSeconds: 180,
    });
    const first = db.beginCreatingPrPhase({
      tenantId,
      patchId: patchA,
      workerId: 'w1',
      leaseSeconds: 180,
    });
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.operation.githubRequestPhase).toBe('creating_pr');
    }
    const second = db.beginCreatingPrPhase({
      tenantId,
      patchId: patchA,
      workerId: 'w1',
      leaseSeconds: 180,
    });
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.reason).toBe('already_creating_pr');
    }
  });

  test('H2: beginCreatingPrPhase refuses after lease loss', () => {
    expect(db.claimDelivery(tenantId, patchA, 'w1', 180)).toBe(true);
    db.ensureDeliveryOperation({
      tenantId,
      patchId: patchA,
      branchName: 'patchversion/pkg-a-2.0.0',
    });
    db.acquireDeliveryOperationLease({
      tenantId,
      patchId: patchA,
      workerId: 'w1',
      leaseSeconds: 60,
    });
    const ops = (
      db as unknown as { data: { deliveryOperations: Record<string, { leaseExpiresAt: string }> } }
    ).data.deliveryOperations;
    ops[patchA].leaseExpiresAt = new Date(Date.now() - 1000).toISOString();
    const result = db.beginCreatingPrPhase({
      tenantId,
      patchId: patchA,
      workerId: 'w1',
      leaseSeconds: 180,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('lease_lost');
  });

  test('H2: beginCreatingPrPhase refuses when PR number present', () => {
    expect(db.claimDelivery(tenantId, patchA, 'w1', 180)).toBe(true);
    db.ensureDeliveryOperation({
      tenantId,
      patchId: patchA,
      branchName: 'patchversion/pkg-a-2.0.0',
    });
    db.acquireDeliveryOperationLease({
      tenantId,
      patchId: patchA,
      workerId: 'w1',
      leaseSeconds: 60,
    });
    db.transitionDeliveryOperation({
      tenantId,
      patchId: patchA,
      workerId: 'w1',
      fromStatus: 'claimed',
      toStatus: 'remote_branch_ensured',
      githubPrNumber: 7,
      githubPrUrl: 'https://github.com/acme/app/pull/7',
    });
    // remote_branch_ensured with PR number is unusual but gate must refuse.
    const result = db.beginCreatingPrPhase({
      tenantId,
      patchId: patchA,
      workerId: 'w1',
      leaseSeconds: 180,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('pr_number_present');
  });

  test('H2: expired claim with live op lease refuses second claim', () => {
    expect(db.claimDelivery(tenantId, patchA, 'w1', 180)).toBe(true);
    db.ensureDeliveryOperation({
      tenantId,
      patchId: patchA,
      branchName: 'patchversion/pkg-a-2.0.0',
    });
    db.acquireDeliveryOperationLease({
      tenantId,
      patchId: patchA,
      workerId: 'w1',
      leaseSeconds: 180,
    });
    const claims = (
      db as unknown as {
        data: { deliveryClaims: Record<string, { expiresAt: string; status: string }> };
      }
    ).data.deliveryClaims;
    claims[patchA].expiresAt = new Date(Date.now() - 1000).toISOString();
    expect(db.claimDelivery(tenantId, patchA, 'w2', 180)).toBe(false);
  });

  test('H2: lease acquire co-extends claim expiry', () => {
    expect(db.claimDelivery(tenantId, patchA, 'w1', 30)).toBe(true);
    const claims = (
      db as unknown as {
        data: { deliveryClaims: Record<string, { expiresAt: string }> };
      }
    ).data.deliveryClaims;
    const before = new Date(claims[patchA].expiresAt).getTime();
    db.ensureDeliveryOperation({
      tenantId,
      patchId: patchA,
      branchName: 'patchversion/pkg-a-2.0.0',
    });
    const leased = db.acquireDeliveryOperationLease({
      tenantId,
      patchId: patchA,
      workerId: 'w1',
      leaseSeconds: 180,
    });
    const after = new Date(claims[patchA].expiresAt).getTime();
    expect(after).toBeGreaterThanOrEqual(before);
    expect(after).toBe(new Date(leased.leaseExpiresAt!).getTime());
  });

  test('B2.2: isTerminalDeliveryOperationStatus and same-status terminal transitions are rejected', () => {
    for (const status of ['local_persisted', 'failed_terminal', 'unresolved_manual_review'] as const) {
      expect(isTerminalDeliveryOperationStatus(status)).toBe(true);
      expect(isValidDeliveryOperationTransition(status, status)).toBe(false);
      expect(() => assertValidDeliveryOperationTransition(status, status)).toThrow(
        DeliveryOperationTransitionError,
      );
    }
    for (const status of ['claimed', 'remote_branch_ensured', 'remote_pr_opened', 'failed_needs_reconcile'] as const) {
      expect(isTerminalDeliveryOperationStatus(status)).toBe(false);
      expect(isValidDeliveryOperationTransition(status, status)).toBe(true);
    }
  });

  test.each([
    ['local_persisted' as const],
    ['failed_terminal' as const],
    ['unresolved_manual_review' as const],
  ])('B2.2: terminal status %s clears worker/lease and blocks stale reacquire and mutation', (terminalStatus) => {
    expect(db.claimDelivery(tenantId, patchA, 'w1', 180)).toBe(true);
    db.ensureDeliveryOperation({
      tenantId,
      patchId: patchA,
      branchName: 'patchversion/pkg-a-2.0.0',
    });
    db.acquireDeliveryOperationLease({
      tenantId,
      patchId: patchA,
      workerId: 'w1',
      leaseSeconds: 180,
    });

    if (terminalStatus === 'local_persisted') {
      db.transitionDeliveryOperation({
        tenantId,
        patchId: patchA,
        workerId: 'w1',
        fromStatus: 'claimed',
        toStatus: 'remote_branch_ensured',
      });
      db.transitionDeliveryOperation({
        tenantId,
        patchId: patchA,
        workerId: 'w1',
        fromStatus: 'remote_branch_ensured',
        toStatus: 'remote_pr_opened',
        githubPrNumber: 12,
        githubPrUrl: 'https://github.com/acme/app/pull/12',
      });
      db.transitionDeliveryOperation({
        tenantId,
        patchId: patchA,
        workerId: 'w1',
        fromStatus: 'remote_pr_opened',
        toStatus: 'local_persisted',
      });
    } else if (terminalStatus === 'failed_terminal') {
      db.transitionDeliveryOperation({
        tenantId,
        patchId: patchA,
        workerId: 'w1',
        fromStatus: 'claimed',
        toStatus: 'failed_terminal',
        lastError: 'confirmed terminal',
      });
    } else {
      db.transitionDeliveryOperation({
        tenantId,
        patchId: patchA,
        workerId: 'w1',
        fromStatus: 'claimed',
        toStatus: 'failed_needs_reconcile',
      });
      db.transitionDeliveryOperation({
        tenantId,
        patchId: patchA,
        workerId: 'w1',
        fromStatus: 'failed_needs_reconcile',
        toStatus: 'unresolved_manual_review',
        lastError: 'identity mismatch',
      });
    }

    for (const checkDb of [db, new PatchversionDatabase(tmpDir)]) {
      const term = checkDb.getDeliveryOperation(tenantId, patchA)!;
      expect(term.status).toBe(terminalStatus);
      expect(term.workerId).toBeUndefined();
      expect(term.leaseExpiresAt).toBeUndefined();
    }

    const beforeSnapshot = db.getDeliveryOperation(tenantId, patchA)!;

    // Stale worker cannot reacquire lease
    expect(() =>
      db.acquireDeliveryOperationLease({
        tenantId,
        patchId: patchA,
        workerId: 'w_stale',
        leaseSeconds: 180,
      }),
    ).toThrow(DeliveryOperationTransitionError);

    // Same-status and outbound terminal transitions rejected (requireLease true and false)
    for (const requireLease of [true, false]) {
      expect(() =>
        db.transitionDeliveryOperation({
          tenantId,
          patchId: patchA,
          workerId: 'w_stale',
          fromStatus: terminalStatus,
          toStatus: terminalStatus,
          requireLease,
          lastError: 'tampered',
          incrementAttempt: true,
        }),
      ).toThrow(DeliveryOperationTransitionError);

      expect(() =>
        db.transitionDeliveryOperation({
          tenantId,
          patchId: patchA,
          workerId: 'w_stale',
          fromStatus: terminalStatus,
          toStatus: 'claimed',
          requireLease,
          lastError: 'revived',
        }),
      ).toThrow(DeliveryOperationTransitionError);
    }

    const cas = db.beginCreatingPrPhase({
      tenantId,
      patchId: patchA,
      workerId: 'w_stale',
      leaseSeconds: 180,
    });
    expect(cas.ok).toBe(false);

    // Zero mutation occurred
    const afterSnapshot = new PatchversionDatabase(tmpDir).getDeliveryOperation(tenantId, patchA)!;
    expect(afterSnapshot).toEqual(beforeSnapshot);
  });

  test('B2.2: terminal operation (including legacy stale future lease) does not block sibling claimDelivery', () => {
    expect(db.claimDelivery(tenantId, patchA, 'w1', 180)).toBe(true);
    db.ensureDeliveryOperation({
      tenantId,
      patchId: patchA,
      branchName: 'patchversion/pkg-a-2.0.0',
    });
    db.acquireDeliveryOperationLease({
      tenantId,
      patchId: patchA,
      workerId: 'w1',
      leaseSeconds: 180,
    });
    db.transitionDeliveryOperation({
      tenantId,
      patchId: patchA,
      workerId: 'w1',
      fromStatus: 'claimed',
      toStatus: 'failed_terminal',
    });
    db.releaseDeliveryClaim(tenantId, patchA, 'released', 'w1');

    // Sibling patchB on same finding claims immediately without waiting for patchA lease expiry.
    expect(db.claimDelivery(tenantId, patchB, 'w2', 180)).toBe(true);
    db.releaseDeliveryClaim(tenantId, patchB, 'released', 'w2');

    // Simulate legacy pre-Batch-2 terminal row that still carries a future leaseExpiresAt.
    const ops = (
      db as unknown as {
        data: { deliveryOperations: Record<string, { workerId?: string; leaseExpiresAt?: string }> };
      }
    ).data.deliveryOperations;
    ops[patchA].workerId = 'w_legacy';
    ops[patchA].leaseExpiresAt = new Date(Date.now() + 300_000).toISOString();
    (db as unknown as { save: () => void }).save();

    expect(db.claimDelivery(tenantId, patchB, 'w3', 180)).toBe(true);
  });

  test('B2.3: JSON reservation extension is monotonic, enforces exact ownership, extends expired reserved rows, and skips committed/released', () => {
    expect(db.claimDelivery(tenantId, patchA, 'w1', 600)).toBe(true);
    const op = db.ensureDeliveryOperation({
      tenantId,
      patchId: patchA,
      branchName: 'patchversion/pkg-a-2.0.0',
    });
    expect(op.reservationId).toBeDefined();

    type RawReservation = {
      id: string;
      tenantId: string;
      patchId: string;
      periodStart: string;
      status: 'reserved' | 'committed' | 'released';
      workerId: string;
      createdAt: string;
      expiresAt: string;
    };
    const raw = db as unknown as {
      data: {
        prQuotaReservations: Record<string, RawReservation>;
        deliveryOperations: Record<string, { reservationId?: string; periodStart?: string }>;
      };
      save: () => void;
    };
    const resRow = Object.values(raw.data.prQuotaReservations).find((r) => r.id === op.reservationId)!;
    const longerIso = new Date(Date.now() + 600_000).toISOString();
    resRow.expiresAt = longerIso;
    raw.save();

    // 1. Shorter extendSeconds must never shorten existing later expiry
    db.acquireDeliveryOperationLease({
      tenantId,
      patchId: patchA,
      workerId: 'w1',
      leaseSeconds: 60,
      reservationExtendSeconds: 30,
    });
    expect(resRow.expiresAt).toBe(longerIso);

    db.transitionDeliveryOperation({
      tenantId,
      patchId: patchA,
      workerId: 'w1',
      fromStatus: 'claimed',
      toStatus: 'remote_branch_ensured',
      reservationExtendSeconds: 15,
    });
    expect(resRow.expiresAt).toBe(longerIso);

    // 2. Expired reserved row linked to recoverable op is extended forward
    resRow.expiresAt = new Date(Date.now() - 60_000).toISOString();
    raw.save();
    db.acquireDeliveryOperationLease({
      tenantId,
      patchId: patchA,
      workerId: 'w1',
      leaseSeconds: 180,
      reservationExtendSeconds: 180,
    });
    expect(new Date(resRow.expiresAt).getTime()).toBeGreaterThan(Date.now() + 120_000);

    // 3. Exact ownership: wrong-patch, missing, and foreign-tenant reservationIds never update another row or fall back
    const shortIso = new Date(Date.now() + 10_000).toISOString();
    resRow.expiresAt = shortIso;
    raw.data.prQuotaReservations['foreign_other_patch'] = {
      id: 'qres_other_patch_b',
      tenantId,
      patchId: patchB,
      periodStart: resRow.periodStart,
      status: 'reserved',
      workerId: 'w-other',
      createdAt: new Date().toISOString(),
      expiresAt: shortIso,
    };
    raw.data.prQuotaReservations['foreign_other_tenant'] = {
      id: 'qres_other_tenant',
      tenantId: 'ten_b23_foreign',
      patchId: patchA,
      periodStart: resRow.periodStart,
      status: 'reserved',
      workerId: 'w-foreign',
      createdAt: new Date().toISOString(),
      expiresAt: shortIso,
    };
    raw.data.prQuotaReservations['other_period_same_patch'] = {
      id: 'qres_other_period_patch_a',
      tenantId,
      patchId: patchA,
      periodStart: '2025-01-01T00:00:00.000Z',
      status: 'reserved',
      workerId: 'w-prev',
      createdAt: new Date().toISOString(),
      expiresAt: shortIso,
    };

    for (const mismatchedId of [
      'qres_other_patch_b',
      'qres_does_not_exist',
      'qres_other_tenant',
    ]) {
      raw.data.deliveryOperations[patchA].reservationId = mismatchedId;
      raw.save();

      db.acquireDeliveryOperationLease({
        tenantId,
        patchId: patchA,
        workerId: 'w1',
        leaseSeconds: 180,
        reservationExtendSeconds: 600,
      });
      expect(resRow.expiresAt).toBe(shortIso);
      expect(raw.data.prQuotaReservations['foreign_other_patch'].expiresAt).toBe(shortIso);
      expect(raw.data.prQuotaReservations['foreign_other_tenant'].expiresAt).toBe(shortIso);
      expect(raw.data.prQuotaReservations['other_period_same_patch'].expiresAt).toBe(shortIso);
    }

    // 4. Absent reservationId (undefined): period-scoped fallback updates only matching (tenant, patch, period) monotonically
    raw.data.deliveryOperations[patchA].reservationId = undefined;
    raw.data.deliveryOperations[patchA].periodStart = resRow.periodStart;
    raw.save();

    db.acquireDeliveryOperationLease({
      tenantId,
      patchId: patchA,
      workerId: 'w1',
      leaseSeconds: 180,
      reservationExtendSeconds: 600,
    });
    const fallbackExtendedIso = resRow.expiresAt;
    expect(new Date(fallbackExtendedIso).getTime()).toBeGreaterThan(Date.now() + 540_000);
    expect(raw.data.prQuotaReservations['other_period_same_patch'].expiresAt).toBe(shortIso);
    expect(raw.data.prQuotaReservations['foreign_other_patch'].expiresAt).toBe(shortIso);
    expect(raw.data.prQuotaReservations['foreign_other_tenant'].expiresAt).toBe(shortIso);

    // Shorter extend via absent-reservationId fallback must never shorten existing later expiry
    db.acquireDeliveryOperationLease({
      tenantId,
      patchId: patchA,
      workerId: 'w1',
      leaseSeconds: 60,
      reservationExtendSeconds: 30,
    });
    expect(resRow.expiresAt).toBe(fallbackExtendedIso);
    expect(raw.data.prQuotaReservations['other_period_same_patch'].expiresAt).toBe(shortIso);
    expect(raw.data.prQuotaReservations['foreign_other_patch'].expiresAt).toBe(shortIso);
    expect(raw.data.prQuotaReservations['foreign_other_tenant'].expiresAt).toBe(shortIso);

    // 5. Committed and released rows are never modified
    raw.data.deliveryOperations[patchA].reservationId = resRow.id;
    resRow.status = 'committed';
    const frozenIso = new Date(Date.now() - 120_000).toISOString();
    resRow.expiresAt = frozenIso;
    raw.save();
    db.acquireDeliveryOperationLease({
      tenantId,
      patchId: patchA,
      workerId: 'w1',
      leaseSeconds: 180,
      reservationExtendSeconds: 600,
    });
    expect(resRow.expiresAt).toBe(frozenIso);

    resRow.status = 'released';
    raw.save();
    db.acquireDeliveryOperationLease({
      tenantId,
      patchId: patchA,
      workerId: 'w1',
      leaseSeconds: 180,
      reservationExtendSeconds: 600,
    });
    expect(resRow.expiresAt).toBe(frozenIso);
  });
});
