import type {
  DeliveryGithubRequestPhase,
  DeliveryOperationStatus,
} from '@patchversion/shared';
import { isTerminalDeliveryOperationStatus } from '../db/delivery-operation';
import {
  DeliveryReservationInvariantError,
  type DeliveryReservationInvariantReason,
} from '../jobs/delivery-errors';

export type TenantPlan = 'developer' | 'repository' | 'organization' | 'enterprise';

/** Monthly non-simulation draft PR limits by plan. Infinity = unlimited. */
export const MONTHLY_PR_QUOTA_BY_PLAN: Record<TenantPlan, number> = {
  developer: 1,
  repository: Number.POSITIVE_INFINITY,
  organization: Number.POSITIVE_INFINITY,
  enterprise: Number.POSITIVE_INFINITY,
};

export class QuotaExceededError extends Error {
  readonly code = 'QUOTA_EXCEEDED';
  readonly statusCode = 402;

  constructor(
    public readonly plan: TenantPlan,
    public readonly used: number,
    public readonly limit: number,
  ) {
    super(
      `Pull request quota exceeded for plan "${plan}": used ${used} of ${limit} non-simulation PRs this month.`,
    );
    this.name = 'QuotaExceededError';
  }
}

export function monthlyPrQuotaForPlan(plan: TenantPlan | string | undefined | null): number {
  const key = (plan || 'developer') as TenantPlan;
  return MONTHLY_PR_QUOTA_BY_PLAN[key] ?? MONTHLY_PR_QUOTA_BY_PLAN.developer;
}

export function startOfUtcMonth(now = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0));
}

export function nextUtcMonthStart(date = new Date()): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1, 0, 0, 0, 0));
}

export interface MonthlyQuotaUsage {
  periodStart: string;
  periodEnd: string;
  used: number;
  held: number;
  total: number;
  limit: number;
  remaining: number;
}

/**
 * STRICT_UTC_MONTH_ISOLATION PR billing period attribution:
 * 1. Committed reservation periodStart (if present)
 * 2. Linked delivery_operation periodStart (if present)
 * 3. PR createdAt fallback
 * Always normalized to canonical UTC month start ISO.
 */
export function resolvePullRequestBillingPeriodStart(input: {
  prCreatedAt: string;
  reservationPeriodStart?: string | null;
  operationPeriodStart?: string | null;
}): string {
  const raw = input.reservationPeriodStart || input.operationPeriodStart || input.prCreatedAt;
  return startOfUtcMonth(new Date(raw)).toISOString();
}

export interface ActivePatchQuotaReservation {
  id: string;
  tenantId: string;
  patchId: string;
  periodStart: string;
  status: 'reserved' | 'committed' | 'released';
  workerId: string;
  expiresAt: string;
  isExpired: boolean;
  isPriorMonth: boolean;
}

export interface DeliveryClaimSnapshot {
  id: string;
  tenantId: string;
  patchId: string;
  workerId: string;
  status: 'active' | 'released' | 'completed';
  expiresAt: string;
  isExpired: boolean;
}

export interface DeliveryOperationQuotaSnapshot {
  status: DeliveryOperationStatus;
  reservationId?: string;
  periodStart?: string;
  workerId?: string;
  leaseExpiresAt?: string;
  isLeaseExpired: boolean;
  githubRequestPhase?: DeliveryGithubRequestPhase;
  githubPrNumber?: number;
}

export type DeliveryQuotaEligibility =
  | {
      decision: 'terminal_operation';
      operationStatus: DeliveryOperationStatus;
    }
  | {
      decision: 'reuse_reserved';
      reservationId: string;
      periodStart: string;
      isPriorMonth: boolean;
    }
  | {
      decision: 'reuse_prior_unlimited_period';
      periodStart: string;
    }
  | {
      decision: 'require_fresh_current_month';
      reason:
        | 'no_operation'
        | 'same_month_unlimited_downgrade'
        | 'no_reservation_history_same_month'
        | 'released_reservation'
        | 'unlinked_with_reservation_history';
      rebindOperation: boolean;
    }
  | {
      decision: 'fail_closed_invariant';
      reason: DeliveryReservationInvariantReason;
      message: string;
      reservationId?: string;
      actualTenantId?: string;
      actualPatchId?: string;
    };

export interface DeliveryQuotaState {
  currentPeriodStart: string;
  plan: TenantPlan;
  limit: number;
  eligibility: DeliveryQuotaEligibility;
  activeReservation: ActivePatchQuotaReservation | null;
  deliveryClaim: DeliveryClaimSnapshot | null;
  hasReservationHistory: boolean;
  hasCommittedReservation: boolean;
  reservationTableAvailable: boolean;
  operation?: DeliveryOperationQuotaSnapshot;
}

export interface ClassifyDeliveryQuotaEligibilityInput {
  tenantId: string;
  patchId: string;
  currentPeriodStart: string;
  operation: {
    status: DeliveryOperationStatus;
    reservationId?: string | null;
    periodStart?: string | null;
  } | null;
  /** Exact lookup by `id = operation.reservationId` WITHOUT filtering tenantId or patchId. */
  linkedReservation: {
    id: string;
    tenantId: string;
    patchId: string;
    periodStart: string;
    status: 'reserved' | 'committed' | 'released';
  } | null;
  /** True if ANY pr_quota_reservations row exists for (tenantId, patchId) in any period/status. */
  hasReservationHistory: boolean;
  /** True if ANY pr_quota_reservations row for (tenantId, patchId) has status === 'committed'. */
  hasCommittedReservation: boolean;
  /** False only on legacy pre-006 PG schema without pr_quota_reservations table. */
  reservationTableAvailable?: boolean;
}

/**
 * Pure deterministic classifier for delivery quota eligibility under STRICT_UTC_MONTH_ISOLATION.
 * Shared by JSON and PostgreSQL stores for exact behavioral parity.
 */
export function classifyDeliveryQuotaEligibility(
  input: ClassifyDeliveryQuotaEligibilityInput,
): DeliveryQuotaEligibility {
  const {
    tenantId,
    patchId,
    operation,
    linkedReservation,
    hasReservationHistory,
    hasCommittedReservation,
    reservationTableAvailable = true,
  } = input;
  const currentPeriodStart = startOfUtcMonth(new Date(input.currentPeriodStart)).toISOString();

  // Option 3A: terminal operations cannot be claimed or re-authorized.
  if (operation && isTerminalDeliveryOperationStatus(operation.status)) {
    return {
      decision: 'terminal_operation',
      operationStatus: operation.status,
    };
  }

  // Case 1: Non-terminal operation with explicit reservationId — validate exact row ownership & status.
  if (operation && operation.reservationId) {
    if (!reservationTableAvailable) {
      return {
        decision: 'require_fresh_current_month',
        reason: 'no_operation',
        rebindOperation: false,
      };
    }

    if (!linkedReservation) {
      return {
        decision: 'fail_closed_invariant',
        reason: 'missing_reservation',
        reservationId: operation.reservationId,
        message: `Delivery operation for tenant ${tenantId} patch ${patchId} references missing quota reservation ${operation.reservationId}; refusing fallback`,
      };
    }

    if (linkedReservation.tenantId !== tenantId) {
      return {
        decision: 'fail_closed_invariant',
        reason: 'tenant_mismatch',
        reservationId: linkedReservation.id,
        actualTenantId: linkedReservation.tenantId,
        message: `Quota reservation ${linkedReservation.id} belongs to tenant ${linkedReservation.tenantId}, expected ${tenantId} for patch ${patchId}`,
      };
    }

    if (linkedReservation.patchId !== patchId) {
      return {
        decision: 'fail_closed_invariant',
        reason: 'patch_mismatch',
        reservationId: linkedReservation.id,
        actualPatchId: linkedReservation.patchId,
        message: `Quota reservation ${linkedReservation.id} belongs to patch ${linkedReservation.patchId}, expected ${patchId} for tenant ${tenantId}`,
      };
    }

    const resPeriodStart = startOfUtcMonth(new Date(linkedReservation.periodStart)).toISOString();

    if (linkedReservation.status === 'committed') {
      return {
        decision: 'fail_closed_invariant',
        reason: 'operation_ownership_mismatch',
        reservationId: linkedReservation.id,
        message: `Quota reservation ${linkedReservation.id} for patch ${patchId} is already committed without a persisted pull request`,
      };
    }

    if (linkedReservation.status === 'released') {
      return {
        decision: 'require_fresh_current_month',
        reason: 'released_reservation',
        rebindOperation: true,
      };
    }

    // status === 'reserved'
    if (operation.periodStart) {
      const opPeriodStart = startOfUtcMonth(new Date(operation.periodStart)).toISOString();
      if (opPeriodStart !== resPeriodStart) {
        return {
          decision: 'fail_closed_invariant',
          reason: 'operation_ownership_mismatch',
          reservationId: linkedReservation.id,
          message: `Delivery operation periodStart (${opPeriodStart}) does not match reservation ${linkedReservation.id} periodStart (${resPeriodStart})`,
        };
      }
    }

    return {
      decision: 'reuse_reserved',
      reservationId: linkedReservation.id,
      periodStart: resPeriodStart,
      isPriorMonth: resPeriodStart < currentPeriodStart,
    };
  }

  // Case 2: No operation.reservationId — orphaned committed reservation still fails closed.
  if (hasCommittedReservation) {
    return {
      decision: 'fail_closed_invariant',
      reason: 'operation_ownership_mismatch',
      message: `Patch ${patchId} has a committed quota reservation without a persisted pull request`,
    };
  }

  // Brand-new delivery (no operation row yet).
  if (!operation) {
    return {
      decision: 'require_fresh_current_month',
      reason: 'no_operation',
      rebindOperation: false,
    };
  }

  // Non-terminal operation with reservationId == null:
  // Prior-month unlimited treatment is allowed ONLY when reservation history is genuinely absent.
  if (hasReservationHistory) {
    return {
      decision: 'require_fresh_current_month',
      reason: 'unlinked_with_reservation_history',
      rebindOperation: true,
    };
  }

  const opPeriodStart = operation.periodStart
    ? startOfUtcMonth(new Date(operation.periodStart)).toISOString()
    : null;

  if (opPeriodStart && opPeriodStart < currentPeriodStart) {
    return {
      decision: 'reuse_prior_unlimited_period',
      periodStart: opPeriodStart,
    };
  }

  return {
    decision: 'require_fresh_current_month',
    reason: opPeriodStart ? 'same_month_unlimited_downgrade' : 'no_reservation_history_same_month',
    rebindOperation: true,
  };
}

export interface PostClaimAuthorizationContext {
  tenantId: string;
  patchId: string;
  workerId: string;
  /**
   * When true (pre-GitHub-POST gate), requires a live delivery_operation lease
   * owned by workerId in addition to the active delivery_claim and quota authorization.
   */
  requireOperationLease?: boolean;
}

export type DeliveryAuthorizationOutcome =
  | { ok: true; fallbackToCountCheck: boolean }
  | {
      ok: false;
      ownershipTransferred: boolean;
      skipReleaseClaim: boolean;
      reason:
        | 'invariant_violation'
        | 'terminal_operation'
        | 'claim_missing_or_inactive'
        | 'claim_expired'
        | 'claim_taken_over'
        | 'operation_missing'
        | 'operation_lease_expired'
        | 'operation_lease_taken_over'
        | 'reservation_missing_or_released'
        | 'reservation_expired'
        | 'reservation_taken_over'
        | 'reservation_linkage_mismatch';
      error: Error;
    };

/**
 * Authoritative post-claim and pre-GitHub-POST verification.
 * Validates delivery_claim ownership & lease validity, delivery_operation status/lease ownership,
 * and secured reservation identity/ownership/status/period/linkage — never re-checking persisted
 * PR counts against plan limits once claimDelivery has secured authorization.
 */
export function verifyPostClaimQuotaAuthorization(
  state: DeliveryQuotaState,
  ctx: PostClaimAuthorizationContext,
): DeliveryAuthorizationOutcome {
  const { tenantId, patchId, workerId, requireOperationLease = false } = ctx;
  const currentPeriodStart = startOfUtcMonth(new Date(state.currentPeriodStart)).toISOString();

  // 1. Delivery claim ownership and lease validity (required for finite AND unlimited plans).
  const claim = state.deliveryClaim;
  if (!claim) {
    return {
      ok: false,
      ownershipTransferred: false,
      skipReleaseClaim: false,
      reason: 'claim_missing_or_inactive',
      error: new Error(`Delivery claim is missing for patch ${patchId}`),
    };
  }
  if (claim.tenantId !== tenantId || claim.patchId !== patchId || claim.workerId !== workerId) {
    return {
      ok: false,
      ownershipTransferred: true,
      skipReleaseClaim: true,
      reason: 'claim_taken_over',
      error: new Error(`Pull request delivery is already in progress for patch ${patchId}`),
    };
  }
  if (claim.status !== 'active') {
    return {
      ok: false,
      ownershipTransferred: false,
      skipReleaseClaim: false,
      reason: 'claim_missing_or_inactive',
      error: new Error(
        `Delivery claim for patch ${patchId} is not active (status=${claim.status})`,
      ),
    };
  }
  if (claim.isExpired) {
    return {
      ok: false,
      ownershipTransferred: false,
      skipReleaseClaim: false,
      reason: 'claim_expired',
      error: new Error(`Delivery claim lease expired for patch ${patchId}`),
    };
  }

  // 2. Invariant violations always fail closed.
  if (state.eligibility.decision === 'fail_closed_invariant') {
    return {
      ok: false,
      ownershipTransferred: false,
      skipReleaseClaim: false,
      reason: 'invariant_violation',
      error: new DeliveryReservationInvariantError({
        reason: state.eligibility.reason,
        tenantId,
        patchId,
        reservationId: state.eligibility.reservationId,
        actualTenantId: state.eligibility.actualTenantId,
        actualPatchId: state.eligibility.actualPatchId,
        message: state.eligibility.message,
      }),
    };
  }

  // 3. Terminal operations always fail closed (Option 3A defense-in-depth).
  if (state.eligibility.decision === 'terminal_operation') {
    const status = state.eligibility.operationStatus;
    const message =
      status === 'unresolved_manual_review'
        ? `Delivery operation for patch ${patchId} requires manual review; refusing automatic retry`
        : status === 'failed_terminal'
          ? `Delivery operation for patch ${patchId} is terminal; refusing retry`
          : `Delivery operation for patch ${patchId} is already locally persisted`;
    return {
      ok: false,
      ownershipTransferred: false,
      skipReleaseClaim: false,
      reason: 'terminal_operation',
      error: new Error(message),
    };
  }

  // 4. Delivery operation lease ownership and validity.
  const op = state.operation;
  if (op) {
    if (op.workerId && op.workerId !== workerId && !op.isLeaseExpired) {
      return {
        ok: false,
        ownershipTransferred: true,
        skipReleaseClaim: true,
        reason: 'operation_lease_taken_over',
        error: new Error(`Pull request delivery is already in progress for patch ${patchId}`),
      };
    }
    if (requireOperationLease) {
      if (!op.workerId || op.workerId !== workerId) {
        const takenOver = Boolean(op.workerId && op.workerId !== workerId);
        return {
          ok: false,
          ownershipTransferred: takenOver,
          skipReleaseClaim: takenOver,
          reason: takenOver ? 'operation_lease_taken_over' : 'operation_lease_expired',
          error: new Error(
            takenOver
              ? `Pull request delivery is already in progress for patch ${patchId}`
              : `Delivery operation lease is missing for patch ${patchId}`,
          ),
        };
      }
      if (op.isLeaseExpired) {
        return {
          ok: false,
          ownershipTransferred: false,
          skipReleaseClaim: false,
          reason: 'operation_lease_expired',
          error: new Error(`Delivery operation lease expired for patch ${patchId}`),
        };
      }
    }
  } else if (requireOperationLease) {
    return {
      ok: false,
      ownershipTransferred: false,
      skipReleaseClaim: false,
      reason: 'operation_missing',
      error: new Error(`Delivery operation is missing before GitHub PR creation for patch ${patchId}`),
    };
  }

  // 5. Unlimited plans do not require a quota reservation row.
  if (!Number.isFinite(state.limit)) {
    return { ok: true, fallbackToCountCheck: false };
  }

  // 6. Prior-month unlimited operation downgraded to finite (only when history is genuinely absent).
  if (state.eligibility.decision === 'reuse_prior_unlimited_period') {
    if (
      !op ||
      isTerminalDeliveryOperationStatus(op.status) ||
      op.reservationId ||
      state.hasReservationHistory ||
      state.eligibility.periodStart >= currentPeriodStart
    ) {
      return {
        ok: false,
        ownershipTransferred: false,
        skipReleaseClaim: false,
        reason: 'reservation_linkage_mismatch',
        error: new DeliveryReservationInvariantError({
          reason: 'operation_ownership_mismatch',
          tenantId,
          patchId,
          message: `Prior-month unlimited eligibility failed invariant verification for patch ${patchId}`,
        }),
      };
    }
    return { ok: true, fallbackToCountCheck: false };
  }

  // 7. Narrow pre-006 schema fallback (pr_quota_reservations table absent).
  if (!state.reservationTableAvailable) {
    return { ok: true, fallbackToCountCheck: true };
  }

  // 8. Finite plan: verify exact secured reservation identity, tenant, patch, status, worker, period, and linkage.
  const res = state.activeReservation;
  if (!res) {
    return {
      ok: false,
      ownershipTransferred: false,
      skipReleaseClaim: false,
      reason: 'reservation_missing_or_released',
      error: new DeliveryReservationInvariantError({
        reason: 'missing_reservation',
        tenantId,
        patchId,
        reservationId: op?.reservationId,
        message: `Active reserved quota reservation is missing or released for patch ${patchId} after claim`,
      }),
    };
  }

  if (res.tenantId !== tenantId) {
    return {
      ok: false,
      ownershipTransferred: false,
      skipReleaseClaim: false,
      reason: 'invariant_violation',
      error: new DeliveryReservationInvariantError({
        reason: 'tenant_mismatch',
        tenantId,
        patchId,
        reservationId: res.id,
        actualTenantId: res.tenantId,
      }),
    };
  }

  if (res.patchId !== patchId) {
    return {
      ok: false,
      ownershipTransferred: false,
      skipReleaseClaim: false,
      reason: 'invariant_violation',
      error: new DeliveryReservationInvariantError({
        reason: 'patch_mismatch',
        tenantId,
        patchId,
        reservationId: res.id,
        actualPatchId: res.patchId,
      }),
    };
  }

  if (res.status !== 'reserved') {
    return {
      ok: false,
      ownershipTransferred: false,
      skipReleaseClaim: false,
      reason: 'reservation_missing_or_released',
      error: new DeliveryReservationInvariantError({
        reason: 'missing_reservation',
        tenantId,
        patchId,
        reservationId: res.id,
        message: `Quota reservation ${res.id} for patch ${patchId} has invalid status "${res.status}" (expected "reserved")`,
      }),
    };
  }

  if (res.workerId !== workerId) {
    return {
      ok: false,
      ownershipTransferred: true,
      skipReleaseClaim: true,
      reason: 'reservation_taken_over',
      error: new Error(`Pull request delivery is already in progress for patch ${patchId}`),
    };
  }

  if (res.isExpired) {
    return {
      ok: false,
      ownershipTransferred: false,
      skipReleaseClaim: false,
      reason: 'reservation_expired',
      error: new DeliveryReservationInvariantError({
        reason: 'missing_reservation',
        tenantId,
        patchId,
        reservationId: res.id,
        message: `Quota reservation ${res.id} for patch ${patchId} has expired`,
      }),
    };
  }

  const resPeriodStart = startOfUtcMonth(new Date(res.periodStart)).toISOString();
  if (resPeriodStart > currentPeriodStart) {
    return {
      ok: false,
      ownershipTransferred: false,
      skipReleaseClaim: false,
      reason: 'reservation_linkage_mismatch',
      error: new DeliveryReservationInvariantError({
        reason: 'operation_ownership_mismatch',
        tenantId,
        patchId,
        reservationId: res.id,
        message: `Quota reservation ${res.id} has future periodStart ${resPeriodStart} > ${currentPeriodStart}`,
      }),
    };
  }

  if (op?.reservationId) {
    if (res.id !== op.reservationId) {
      return {
        ok: false,
        ownershipTransferred: false,
        skipReleaseClaim: false,
        reason: 'reservation_linkage_mismatch',
        error: new DeliveryReservationInvariantError({
          reason: 'operation_ownership_mismatch',
          tenantId,
          patchId,
          reservationId: op.reservationId,
          message: `Active reservation ${res.id} does not match operation reservationId ${op.reservationId}`,
        }),
      };
    }
    if (op.periodStart) {
      const opPeriodStart = startOfUtcMonth(new Date(op.periodStart)).toISOString();
      if (opPeriodStart !== resPeriodStart) {
        return {
          ok: false,
          ownershipTransferred: false,
          skipReleaseClaim: false,
          reason: 'reservation_linkage_mismatch',
          error: new DeliveryReservationInvariantError({
            reason: 'operation_ownership_mismatch',
            tenantId,
            patchId,
            reservationId: res.id,
            message: `Delivery operation periodStart (${opPeriodStart}) does not match reservation ${res.id} periodStart (${resPeriodStart})`,
          }),
        };
      }
    }
  } else if (op) {
    // Non-terminal operation exists with no reservationId on a finite plan:
    // claimDelivery must have rebound it for current-month authorization, unless it was prior-month unlimited (handled above).
    return {
      ok: false,
      ownershipTransferred: false,
      skipReleaseClaim: false,
      reason: 'reservation_linkage_mismatch',
      error: new DeliveryReservationInvariantError({
        reason: 'operation_ownership_mismatch',
        tenantId,
        patchId,
        reservationId: res.id,
        message: `Delivery operation for patch ${patchId} is not linked to active reservation ${res.id}`,
      }),
    };
  } else {
    // Brand-new delivery (before ensureDeliveryOperation):
    // Accept current-month OR prior-month unexpired reservation owned by this worker
    // (e.g., claimDelivery occurred immediately before UTC midnight rollover).
    // Future periods (resPeriodStart > currentPeriodStart), tenant/patch mismatch,
    // non-reserved status, foreign workerId, and expiry are already rejected above.
    if (resPeriodStart > currentPeriodStart) {
      return {
        ok: false,
        ownershipTransferred: false,
        skipReleaseClaim: false,
        reason: 'reservation_linkage_mismatch',
        error: new DeliveryReservationInvariantError({
          reason: 'operation_ownership_mismatch',
          tenantId,
          patchId,
          reservationId: res.id,
          message: `Pre-operation reservation ${res.id} has future periodStart ${resPeriodStart} > ${currentPeriodStart}`,
        }),
      };
    }
  }

  return { ok: true, fallbackToCountCheck: false };
}

export function assertMonthlyPrQuotaAvailable(input: {
  plan: TenantPlan | string | undefined | null;
  usedThisMonth: number;
}): void {
  const limit = monthlyPrQuotaForPlan(input.plan);
  if (!Number.isFinite(limit)) return;
  if (input.usedThisMonth >= limit) {
    throw new QuotaExceededError(
      (input.plan as TenantPlan) || 'developer',
      input.usedThisMonth,
      limit,
    );
  }
}
