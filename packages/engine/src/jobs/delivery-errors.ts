/**
 * Thrown when a finding already has a persisted draft PR for a different patch.
 * Callers must not treat another patch's PR as a successful delivery for this patchId.
 */
export class PatchPrConflictError extends Error {
  readonly code = 'PATCH_PR_CONFLICT';
  readonly statusCode = 409;
  readonly existingPullRequestId: string;
  readonly existingPatchId: string;
  readonly requestedPatchId: string;
  readonly findingId: string;

  constructor(input: {
    findingId: string;
    requestedPatchId: string;
    existingPatchId: string;
    existingPullRequestId: string;
  }) {
    super(
      `A pull request already exists for finding ${input.findingId} from patch ${input.existingPatchId}; refusing to deliver patch ${input.requestedPatchId}`,
    );
    this.name = 'PatchPrConflictError';
    this.findingId = input.findingId;
    this.requestedPatchId = input.requestedPatchId;
    this.existingPatchId = input.existingPatchId;
    this.existingPullRequestId = input.existingPullRequestId;
  }
}

export type DeliveryReservationInvariantReason =
  | 'missing_reservation'
  | 'tenant_mismatch'
  | 'patch_mismatch'
  | 'operation_ownership_mismatch';

/**
 * Thrown when savePullRequest encounters a broken or foreign-owned quota reservation
 * reference on a durable delivery operation. Callers and stores must fail closed and
 * roll back rather than falling back to another reservation.
 */
export class DeliveryReservationInvariantError extends Error {
  readonly code = 'DELIVERY_RESERVATION_INVARIANT_VIOLATION';
  readonly reason: DeliveryReservationInvariantReason;
  readonly tenantId: string;
  readonly patchId: string;
  readonly reservationId?: string;
  readonly actualTenantId?: string;
  readonly actualPatchId?: string;

  constructor(input: {
    reason: DeliveryReservationInvariantReason;
    tenantId: string;
    patchId: string;
    reservationId?: string;
    actualTenantId?: string;
    actualPatchId?: string;
    message?: string;
  }) {
    const defaultMessage =
      input.reason === 'missing_reservation'
        ? `Delivery operation for tenant ${input.tenantId} patch ${input.patchId} references missing quota reservation ${input.reservationId}; refusing fallback`
        : input.reason === 'tenant_mismatch'
          ? `Quota reservation ${input.reservationId} belongs to tenant ${input.actualTenantId}, expected ${input.tenantId} for patch ${input.patchId}`
          : input.reason === 'patch_mismatch'
            ? `Quota reservation ${input.reservationId} belongs to patch ${input.actualPatchId}, expected ${input.patchId} for tenant ${input.tenantId}`
            : `Delivery operation ownership mismatch for tenant ${input.tenantId} patch ${input.patchId}`;
    super(input.message ?? defaultMessage);
    this.name = 'DeliveryReservationInvariantError';
    this.reason = input.reason;
    this.tenantId = input.tenantId;
    this.patchId = input.patchId;
    this.reservationId = input.reservationId;
    this.actualTenantId = input.actualTenantId;
    this.actualPatchId = input.actualPatchId;
  }
}
