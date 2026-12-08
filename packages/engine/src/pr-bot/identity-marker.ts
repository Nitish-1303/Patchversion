import type { CreatedPullRequest } from '../github/client';

/**
 * S5.3 — deterministic PR body identity marker.
 * Generated only from trusted server-side delivery context (tenantId + patchId).
 * Never accept a caller-supplied marker string as authoritative without regenerating
 * and comparing against expected tenant/patch.
 */

const MARKER_PREFIX = '<!-- trypatchbay:v1:tenant:';
const MARKER_MID = ':patch:';
const MARKER_SUFFIX = ' -->';

/** Conservative ID charset used in markers (matches current tenant/patch id style). */
const ID_CHARSET = /^[A-Za-z0-9_-]+$/;

export interface PrIdentityMarkerParts {
  tenantId: string;
  patchId: string;
}

export type PrIdentityFailureReason =
  | 'missing_marker'
  | 'malformed_marker'
  | 'ambiguous_markers'
  | 'tenant_mismatch'
  | 'patch_mismatch'
  | 'branch_mismatch'
  | 'base_branch_mismatch'
  | 'head_sha_mismatch'
  | 'missing_expected_sha'
  | 'repository_mismatch'
  | 'installation_mismatch'
  | 'pr_closed'
  | 'multiple_candidates'
  | 'no_identity_match'
  | 'lookup_failed'
  | 'lookup_incomplete'
  | 'missing_installation'
  | 'missing_base_branch';

export interface PrIdentityVerificationInput {
  expectedTenantId: string;
  expectedPatchId: string;
  expectedBranch: string;
  expectedBaseBranch: string;
  /** Must already be persisted from TryPatchBay's own commit — never from the candidate PR. */
  expectedCommitSha: string | null | undefined;
  expectedRepositoryFullName: string;
  expectedGithubInstallationId?: number | null;
  observedGithubInstallationId?: number | null;
  candidate: CreatedPullRequest;
  /** Optional: full name of the repo the candidate was fetched from (`owner/name`). */
  candidateRepositoryFullName?: string;
  /**
   * Production GitHub App path: installation IDs and candidate baseBranch are mandatory.
   * Demo/offline paths must leave this false/undefined.
   */
  requireProductionMetadata?: boolean;
}

export interface PrIdentityVerificationResult {
  ok: boolean;
  reason?: PrIdentityFailureReason;
  detail?: string;
  parsed?: PrIdentityMarkerParts | null;
}

export class PrIdentityMismatchError extends Error {
  readonly code = 'PR_IDENTITY_MISMATCH';
  readonly reason: PrIdentityFailureReason;

  constructor(reason: PrIdentityFailureReason, detail?: string) {
    super(detail || `Pull request identity verification failed: ${reason}`);
    this.name = 'PrIdentityMismatchError';
    this.reason = reason;
  }
}

export function generatePrIdentityMarker(tenantId: string, patchId: string): string {
  if (!ID_CHARSET.test(tenantId) || !ID_CHARSET.test(patchId)) {
    throw new Error('Cannot generate PR identity marker: tenantId/patchId contain unsupported characters');
  }
  return `${MARKER_PREFIX}${tenantId}${MARKER_MID}${patchId}${MARKER_SUFFIX}`;
}

const MARKER_GLOBAL_RE =
  /<!--\s*trypatchbay:v1:tenant:([A-Za-z0-9_-]+):patch:([A-Za-z0-9_-]+)\s*-->/g;

/**
 * Parse identity markers from a PR body.
 * Returns null when none present (legacy / unmarked).
 * Throws PrIdentityMismatchError on malformed or conflicting markers.
 */
export function parsePrIdentityMarkers(body: string | null | undefined): PrIdentityMarkerParts | null {
  if (!body) return null;

  const matches: PrIdentityMarkerParts[] = [];
  MARKER_GLOBAL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = MARKER_GLOBAL_RE.exec(body)) !== null) {
    matches.push({ tenantId: m[1], patchId: m[2] });
  }

  if (matches.length === 0) {
    // Detect near-miss / malformed trypatchbay markers that must not be treated as legacy-absent.
    if (/trypatchbay\s*:\s*v1/i.test(body) || /<!--\s*trypatchbay/i.test(body)) {
      throw new PrIdentityMismatchError(
        'malformed_marker',
        'PR body contains a malformed TryPatchBay identity marker',
      );
    }
    return null;
  }

  const first = matches[0];
  for (const other of matches.slice(1)) {
    if (other.tenantId !== first.tenantId || other.patchId !== first.patchId) {
      throw new PrIdentityMismatchError(
        'ambiguous_markers',
        'PR body contains conflicting TryPatchBay identity markers',
      );
    }
  }

  // Require the exact canonical form for the resolved identity (rejects whitespace variants as authoritative).
  const canonical = generatePrIdentityMarker(first.tenantId, first.patchId);
  if (!body.includes(canonical)) {
    throw new PrIdentityMismatchError(
      'malformed_marker',
      'PR body marker is not in the canonical TryPatchBay identity form',
    );
  }

  return first;
}

/** Embed the canonical marker once at the end of a prepared PR body. */
export function embedPrIdentityMarker(body: string, tenantId: string, patchId: string): string {
  const marker = generatePrIdentityMarker(tenantId, patchId);
  if (body.includes(marker)) return body;
  const trimmed = body.replace(/\s+$/, '');
  return `${trimmed}\n\n${marker}\n`;
}

/**
 * Verify a candidate remote PR against trusted delivery context.
 * Does not mutate expectedCommitSha — callers must never write observed SHA into expected.
 */
export function verifyCandidatePrIdentity(
  input: PrIdentityVerificationInput,
): PrIdentityVerificationResult {
  const {
    expectedTenantId,
    expectedPatchId,
    expectedBranch,
    expectedBaseBranch,
    expectedCommitSha,
    expectedRepositoryFullName,
    expectedGithubInstallationId,
    observedGithubInstallationId,
    candidate,
    candidateRepositoryFullName,
    requireProductionMetadata,
  } = input;

  if (!expectedCommitSha) {
    return {
      ok: false,
      reason: 'missing_expected_sha',
      detail: 'Cannot adopt remote PR without a persisted expectedCommitSha from our own commit',
    };
  }

  if (
    candidateRepositoryFullName &&
    normalizeRepoFullName(candidateRepositoryFullName) !==
      normalizeRepoFullName(expectedRepositoryFullName)
  ) {
    return {
      ok: false,
      reason: 'repository_mismatch',
      detail: `Expected repository ${expectedRepositoryFullName}, candidate fetched from ${candidateRepositoryFullName}`,
    };
  }

  if (requireProductionMetadata) {
    if (expectedGithubInstallationId == null || observedGithubInstallationId == null) {
      return {
        ok: false,
        reason: 'missing_installation',
        detail:
          'Production adoption requires both expected and observed GitHub installation IDs',
      };
    }
    if (!candidate.baseBranch) {
      return {
        ok: false,
        reason: 'missing_base_branch',
        detail: 'Production adoption requires candidate base branch metadata from GitHub',
      };
    }
  }

  if (
    expectedGithubInstallationId != null &&
    observedGithubInstallationId != null &&
    expectedGithubInstallationId !== observedGithubInstallationId
  ) {
    return {
      ok: false,
      reason: 'installation_mismatch',
      detail: `Expected GitHub installation ${expectedGithubInstallationId}, observed ${observedGithubInstallationId}`,
    };
  }

  if (candidate.branch !== expectedBranch) {
    return {
      ok: false,
      reason: 'branch_mismatch',
      detail: `Expected head branch ${expectedBranch}, found ${candidate.branch}`,
    };
  }

  if (requireProductionMetadata || candidate.baseBranch) {
    if (!candidate.baseBranch || candidate.baseBranch !== expectedBaseBranch) {
      return {
        ok: false,
        reason: 'base_branch_mismatch',
        detail: `Expected base branch ${expectedBaseBranch}, found ${candidate.baseBranch || '(missing)'}`,
      };
    }
  }

  if (candidate.state === 'closed') {
    return {
      ok: false,
      reason: 'pr_closed',
      detail: 'Candidate PR is closed on GitHub',
    };
  }

  if (!candidate.commitSha || candidate.commitSha !== expectedCommitSha) {
    return {
      ok: false,
      reason: 'head_sha_mismatch',
      detail: `Expected head SHA ${expectedCommitSha}, observed ${candidate.commitSha || '(empty)'}`,
    };
  }

  let parsed: PrIdentityMarkerParts | null;
  try {
    parsed = parsePrIdentityMarkers(candidate.body);
  } catch (err) {
    if (err instanceof PrIdentityMismatchError) {
      return { ok: false, reason: err.reason, detail: err.message, parsed: null };
    }
    throw err;
  }

  if (!parsed) {
    return {
      ok: false,
      reason: 'missing_marker',
      detail: 'Legacy or unmarked PR cannot be automatically adopted',
      parsed: null,
    };
  }

  if (parsed.tenantId !== expectedTenantId) {
    return {
      ok: false,
      reason: 'tenant_mismatch',
      detail: `Marker tenant ${parsed.tenantId} does not match expected ${expectedTenantId}`,
      parsed,
    };
  }

  if (parsed.patchId !== expectedPatchId) {
    return {
      ok: false,
      reason: 'patch_mismatch',
      detail: `Marker patch ${parsed.patchId} does not match expected ${expectedPatchId}`,
      parsed,
    };
  }

  // Defense in depth: body must contain the exact marker we would generate for this delivery.
  const expectedMarker = generatePrIdentityMarker(expectedTenantId, expectedPatchId);
  if (!candidate.body.includes(expectedMarker)) {
    return {
      ok: false,
      reason: 'malformed_marker',
      detail: 'PR body does not contain the exact expected identity marker',
      parsed,
    };
  }

  return { ok: true, parsed };
}

/**
 * Select at most one adoptable candidate from a GET result set.
 * Multiple candidates → failure (manual review); zero identity matches → failure.
 */
export function selectAdoptablePr(
  candidates: CreatedPullRequest[],
  baseInput: Omit<PrIdentityVerificationInput, 'candidate'>,
): { ok: true; pr: CreatedPullRequest } | { ok: false; reason: PrIdentityFailureReason; detail: string } {
  if (candidates.length === 0) {
    return { ok: false, reason: 'no_identity_match', detail: 'No candidate pull requests returned' };
  }

  if (!baseInput.expectedCommitSha) {
    return {
      ok: false,
      reason: 'missing_expected_sha',
      detail: 'Cannot adopt remote PR without a persisted expectedCommitSha from our own commit',
    };
  }

  if (candidates.length > 1) {
    // Even if one would match, multiple branch heads are ambiguous — never auto-adopt.
    return {
      ok: false,
      reason: 'multiple_candidates',
      detail: `Found ${candidates.length} candidate PRs for branch ${baseInput.expectedBranch}; refusing automatic adoption`,
    };
  }

  const result = verifyCandidatePrIdentity({ ...baseInput, candidate: candidates[0] });
  if (!result.ok) {
    return {
      ok: false,
      reason: result.reason || 'no_identity_match',
      detail: result.detail || 'Candidate PR failed identity verification',
    };
  }

  return { ok: true, pr: candidates[0] };
}

function normalizeRepoFullName(fullName: string): string {
  return fullName.trim().replace(/\\/g, '/').toLowerCase();
}
