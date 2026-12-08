import type {
  DeliveryGithubRequestPhase,
  DeliveryOperationRecord,
  DeliveryOperationStatus,
  DeliveryReconcileStatus,
} from '@patchversion/shared';

/** Statuses that must retain quota reservations (founder-approved). */
export const RECOVERABLE_DELIVERY_OPERATION_STATUSES: readonly DeliveryOperationStatus[] = [
  'claimed',
  'remote_branch_ensured',
  'remote_pr_opened',
  'failed_needs_reconcile',
] as const;

export const TERMINAL_DELIVERY_OPERATION_STATUSES: readonly DeliveryOperationStatus[] = [
  'local_persisted',
  'failed_terminal',
  'unresolved_manual_review',
] as const;

const ALLOWED_TRANSITIONS: Record<DeliveryOperationStatus, readonly DeliveryOperationStatus[]> = {
  claimed: ['remote_branch_ensured', 'failed_needs_reconcile', 'failed_terminal'],
  remote_branch_ensured: ['remote_pr_opened', 'failed_needs_reconcile', 'failed_terminal'],
  remote_pr_opened: ['local_persisted', 'failed_needs_reconcile'],
  failed_needs_reconcile: [
    'remote_pr_opened',
    'local_persisted',
    'unresolved_manual_review',
    'failed_terminal',
  ],
  local_persisted: [],
  failed_terminal: [],
  unresolved_manual_review: [],
};

export function deliveryOperationIdempotencyKey(tenantId: string, patchId: string): string {
  return `tenant:${tenantId}:patch:${patchId}:delivery`;
}

export function isDeliveryOperationRecoverable(status: DeliveryOperationStatus): boolean {
  return (RECOVERABLE_DELIVERY_OPERATION_STATUSES as readonly string[]).includes(status);
}

export function isTerminalDeliveryOperationStatus(status: DeliveryOperationStatus): boolean {
  return (TERMINAL_DELIVERY_OPERATION_STATUSES as readonly string[]).includes(status);
}

/** SQL boolean predicate for non-terminal delivery_operations rows (parity with migration 007). */
export const SQL_NON_TERMINAL_DELIVERY_OPERATION_STATUS =
  `status NOT IN ('local_persisted', 'failed_terminal', 'unresolved_manual_review')`;

/** Status-only retain (recoverable + unresolved_manual_review). Prefer the full semantic helper. */
export function shouldRetainDeliveryQuotaReservation(
  status: DeliveryOperationStatus,
): boolean {
  return isDeliveryOperationRecoverable(status) || status === 'unresolved_manual_review';
}

/** Status list for status-only callers. Do not use alone for period/claim sweeps (M5). */
export const QUOTA_RETAINING_DELIVERY_OPERATION_STATUSES: readonly DeliveryOperationStatus[] = [
  ...RECOVERABLE_DELIVERY_OPERATION_STATUSES,
  'unresolved_manual_review',
] as const;

/**
 * Full M4/M5 quota-retention semantics for a delivery operation row.
 * Missing op → false for period/claim sweeps (claim-only abandon may release).
 * Explicit releaseQuota APIs must still fail-closed when the op row is missing.
 *
 * Retain when recoverable / unresolved_manual_review OR any remote-create ambiguity signal.
 */
export type DeliveryQuotaRetainFields = Pick<
  DeliveryOperationRecord,
  'status' | 'githubRequestPhase' | 'githubPrNumber' | 'reconcileStatus'
>;

export function shouldRetainQuotaAgainstDeliveryOperation(
  op: DeliveryQuotaRetainFields | null | undefined,
): boolean {
  if (!op) return false;
  if (shouldRetainDeliveryQuotaReservation(op.status)) return true;
  if (op.githubRequestPhase === 'creating_pr') return true;
  if (op.githubPrNumber != null) return true;
  if (op.reconcileStatus === 'inconclusive') return true;
  return false;
}

/**
 * SQL boolean predicate (aliased as `d`) matching shouldRetainQuotaAgainstDeliveryOperation.
 * Used inside NOT EXISTS / WHERE for period sweeps and claim-release quota guards.
 */
export const SQL_RETAIN_QUOTA_AGAINST_DELIVERY_OPERATION = `(
  d.status IN (
    'claimed',
    'remote_branch_ensured',
    'remote_pr_opened',
    'failed_needs_reconcile',
    'unresolved_manual_review'
  )
  OR d.github_request_phase = 'creating_pr'
  OR d.github_pr_number IS NOT NULL
  OR d.reconcile_status = 'inconclusive'
)`;

/** Statuses that may enter the creating_pr create-intent gate. */
export const CREATING_PR_ELIGIBLE_STATUSES: readonly DeliveryOperationStatus[] = [
  'claimed',
  'remote_branch_ensured',
  'failed_needs_reconcile',
] as const;

export type BeginCreatingPrPhaseResult =
  | { ok: true; operation: DeliveryOperationRecord }
  | {
      ok: false;
      reason: 'lease_lost' | 'already_creating_pr' | 'pr_number_present' | 'ineligible_status' | 'not_found';
      operation?: DeliveryOperationRecord;
      holderWorkerId?: string;
    };

export interface BeginCreatingPrPhaseInput {
  tenantId: string;
  patchId: string;
  workerId: string;
  /** Renew lease on successful CAS (default 180). */
  leaseSeconds?: number;
  reservationExtendSeconds?: number;
}

/**
 * Lock order for overlapping claim / lease / transition / release paths (S5.2):
 * 1. tenants (id) FOR UPDATE
 * 2. findings (tenant_id, id) FOR UPDATE
 * 3. delivery_operations (tenant_id, patch_id) FOR UPDATE (when an op row exists)
 * 4. delivery_claims / pr_quota_reservations updates
 *
 * Enforced on: claimDelivery, acquireDeliveryOperationLease, transitionDeliveryOperation,
 * beginCreatingPrPhase, releaseQuotaForFailedTerminalOperation, releaseDeliveryClaim.
 * Pre-lock peeks are not authoritative — revalidate tenant/patch/finding/op after locks.
 * JSON store is single-process (semantics only; no row locks).
 */

export function isValidDeliveryOperationTransition(
  from: DeliveryOperationStatus,
  to: DeliveryOperationStatus,
): boolean {
  if (isTerminalDeliveryOperationStatus(from)) {
    // Terminal operations are immutable: reject all outbound and same-status transitions.
    return false;
  }
  if (from === to) {
    // Same-status updates are allowed only for non-terminal metadata refresh under an active lease
    // (handled by callers via transition with from===to for field patches).
    return true;
  }
  return ALLOWED_TRANSITIONS[from]?.includes(to) ?? false;
}

export function assertValidDeliveryOperationTransition(
  from: DeliveryOperationStatus,
  to: DeliveryOperationStatus,
): void {
  if (!isValidDeliveryOperationTransition(from, to)) {
    throw new DeliveryOperationTransitionError(from, to);
  }
}

export class DeliveryOperationTransitionError extends Error {
  readonly code = 'DELIVERY_OPERATION_INVALID_TRANSITION';
  readonly fromStatus: DeliveryOperationStatus;
  readonly toStatus: DeliveryOperationStatus;

  constructor(fromStatus: DeliveryOperationStatus, toStatus: DeliveryOperationStatus) {
    super(`Invalid delivery operation transition: ${fromStatus} → ${toStatus}`);
    this.name = 'DeliveryOperationTransitionError';
    this.fromStatus = fromStatus;
    this.toStatus = toStatus;
  }
}

export class DeliveryOperationLeaseError extends Error {
  readonly code = 'DELIVERY_OPERATION_LEASE_HELD';
  readonly patchId: string;
  readonly holderWorkerId?: string;

  constructor(patchId: string, holderWorkerId?: string) {
    super(
      holderWorkerId
        ? `Delivery operation lease for patch ${patchId} is held by worker ${holderWorkerId}`
        : `Delivery operation lease for patch ${patchId} could not be acquired`,
    );
    this.name = 'DeliveryOperationLeaseError';
    this.patchId = patchId;
    this.holderWorkerId = holderWorkerId;
  }
}

export class DeliveryOperationConflictError extends Error {
  readonly code = 'DELIVERY_OPERATION_FINDING_CONFLICT';
  readonly findingId: string;
  readonly patchId: string;
  readonly conflictingPatchId: string;

  constructor(findingId: string, patchId: string, conflictingPatchId: string) {
    super(
      `Finding ${findingId} already has a non-terminal delivery operation for patch ${conflictingPatchId}; refusing patch ${patchId}`,
    );
    this.name = 'DeliveryOperationConflictError';
    this.findingId = findingId;
    this.patchId = patchId;
    this.conflictingPatchId = conflictingPatchId;
  }
}

export interface EnsureDeliveryOperationInput {
  tenantId: string;
  patchId: string;
  branchName: string;
  workerId?: string;
  leaseSeconds?: number;
  githubInstallationId?: number;
  reservationId?: string;
  periodStart?: string;
  expectedCommitSha?: string;
  maxAttempts?: number;
  maxReconcileAttempts?: number;
}

export interface TransitionDeliveryOperationInput {
  tenantId: string;
  patchId: string;
  workerId: string;
  fromStatus: DeliveryOperationStatus;
  toStatus: DeliveryOperationStatus;
  /** When true (default), worker must hold a non-expired lease. */
  requireLease?: boolean;
  expectedCommitSha?: string;
  commitSha?: string;
  githubPrNumber?: number;
  githubPrUrl?: string;
  githubRequestPhase?: DeliveryGithubRequestPhase;
  reconcileStatus?: DeliveryReconcileStatus;
  lastError?: string | null;
  lastErrorCode?: string | null;
  /**
   * Increments attemptCount, which tracks failed delivery attempts requiring retry or
   * reconciliation (not every GitHub HTTP POST). Successful deliveries and verified 422
   * adoptions that complete local persistence do not increment attemptCount.
   */
  incrementAttempt?: boolean;
  incrementReconcileAttempt?: boolean;
  nextRetryAt?: string | null;
  reservationId?: string;
  periodStart?: string;
  githubInstallationId?: number;
  /** Extend linked reserved quota by this many seconds when status remains/becomes recoverable. */
  reservationExtendSeconds?: number;
}

export interface AcquireDeliveryOperationLeaseInput {
  tenantId: string;
  patchId: string;
  workerId: string;
  leaseSeconds?: number;
  /** Extend linked reserved quota by this many seconds when op is recoverable (default = leaseSeconds). */
  reservationExtendSeconds?: number;
}

export function defaultDeliveryOperationRecord(
  input: EnsureDeliveryOperationInput & {
    id: string;
    findingId: string;
    repositoryId: string;
    nowIso: string;
    leaseExpiresAt?: string;
  },
): DeliveryOperationRecord {
  return {
    id: input.id,
    tenantId: input.tenantId,
    findingId: input.findingId,
    patchId: input.patchId,
    repositoryId: input.repositoryId,
    branchName: input.branchName,
    status: 'claimed',
    workerId: input.workerId,
    leaseExpiresAt: input.leaseExpiresAt,
    attemptCount: 0,
    maxAttempts: input.maxAttempts ?? 8,
    reconcileAttemptCount: 0,
    maxReconcileAttempts: input.maxReconcileAttempts ?? 8,
    idempotencyKey: deliveryOperationIdempotencyKey(input.tenantId, input.patchId),
    githubInstallationId: input.githubInstallationId,
    expectedCommitSha: input.expectedCommitSha,
    reservationId: input.reservationId,
    periodStart: input.periodStart,
    reconcileStatus: 'none',
    githubRequestPhase: 'none',
    createdAt: input.nowIso,
    updatedAt: input.nowIso,
  };
}
