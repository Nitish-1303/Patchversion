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
