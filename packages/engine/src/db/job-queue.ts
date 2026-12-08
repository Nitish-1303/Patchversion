import type { JobRecord, JobStatus } from '@patchversion/shared';

/** Default job lease timeout in milliseconds (10 minutes; parity with PostgreSQL INTERVAL '10 minutes'). */
export const JOB_LEASE_TIMEOUT_MS = 600_000;

/** Default retry backoff base in milliseconds (`2^attempts * 1000`). */
export const DEFAULT_JOB_RETRY_BASE_MS = 1000;

export const TERMINAL_JOB_STATUSES: readonly JobStatus[] = [
  'completed',
  'failed',
  'cancelled',
] as const;

export const SQL_TERMINAL_JOB_STATUS =
  `status IN ('completed', 'failed', 'cancelled')`;

export const SQL_NON_TERMINAL_JOB_STATUS =
  `status NOT IN ('completed', 'failed', 'cancelled')`;

export function isTerminalJobStatus(status: JobStatus): boolean {
  return (TERMINAL_JOB_STATUSES as readonly string[]).includes(status);
}

export type JobLeaseErrorReason =
  | 'invalid_worker_id'
  | 'worker_mismatch'
  | 'lease_expired'
  | 'not_locked';

export class JobLeaseError extends Error {
  readonly code = 'JOB_LEASE_ERROR';
  readonly reason: JobLeaseErrorReason;
  readonly jobId?: string;
  readonly expectedWorkerId?: string;
  readonly actualWorkerId?: string;

  constructor(input: {
    reason: JobLeaseErrorReason;
    jobId?: string;
    expectedWorkerId?: string;
    actualWorkerId?: string;
    message?: string;
  }) {
    const defaultMessage =
      input.reason === 'invalid_worker_id'
        ? `Valid non-empty workerId is required${input.jobId ? ` for job ${input.jobId}` : ''}`
        : input.reason === 'worker_mismatch'
          ? `Job ${input.jobId ?? 'unknown'} is owned by worker ${input.actualWorkerId ?? 'none'}, not ${input.expectedWorkerId ?? 'unknown'}`
          : input.reason === 'lease_expired'
            ? `Job ${input.jobId ?? 'unknown'} lease has expired for worker ${input.expectedWorkerId ?? 'unknown'}`
            : `Job ${input.jobId ?? 'unknown'} does not hold an active worker lock`;
    super(input.message ?? defaultMessage);
    this.name = 'JobLeaseError';
    this.reason = input.reason;
    this.jobId = input.jobId;
    this.expectedWorkerId = input.expectedWorkerId;
    this.actualWorkerId = input.actualWorkerId;
  }
}

export class JobTransitionError extends Error {
  readonly code = 'JOB_TRANSITION_ERROR';
  readonly jobId: string;
  readonly fromStatus: JobStatus;
  readonly toStatus: JobStatus;

  constructor(jobId: string, fromStatus: JobStatus, toStatus: JobStatus, message?: string) {
    super(
      message ??
        `Invalid job status transition for ${jobId}: ${fromStatus} -> ${toStatus}`,
    );
    this.name = 'JobTransitionError';
    this.jobId = jobId;
    this.fromStatus = fromStatus;
    this.toStatus = toStatus;
  }
}

/**
 * Validates that a worker identifier is a non-empty, non-whitespace string without NUL bytes.
 * Returns the trimmed worker identifier or null if invalid.
 */
export function parseRequiredJobWorkerId(workerId: string | undefined | null): string | null {
  if (typeof workerId !== 'string') return null;
  if (workerId.includes('\0')) return null;
  const trimmed = workerId.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function assertValidJobWorkerId(
  workerId: string | undefined | null,
  jobId?: string,
): string {
  const valid = parseRequiredJobWorkerId(workerId);
  if (!valid) {
    throw new JobLeaseError({ reason: 'invalid_worker_id', jobId });
  }
  return valid;
}

/**
 * Unified retry backoff across JSON and PostgreSQL stores.
 * Uses `2^attempts * 1000` ms by default; respects explicit `retryDelayMs` including `0`.
 */
export function calculateJobRetryDelayMs(attempts: number, retryDelayMs?: number): number {
  if (retryDelayMs !== undefined) {
    if (!Number.isFinite(retryDelayMs) || retryDelayMs < 0) return 0;
    return Math.floor(retryDelayMs);
  }
  const exp = Number.isFinite(attempts) && attempts > 0 ? Math.floor(attempts) : 0;
  return Math.pow(2, exp) * DEFAULT_JOB_RETRY_BASE_MS;
}

/**
 * Deterministic FIFO comparator for job claiming: `runAfter ASC, createdAt ASC, id ASC`.
 */
export function compareJobsForClaim(
  a: Pick<JobRecord, 'runAfter' | 'createdAt' | 'id'>,
  b: Pick<JobRecord, 'runAfter' | 'createdAt' | 'id'>,
): number {
  const runDiff = new Date(a.runAfter).getTime() - new Date(b.runAfter).getTime();
  if (runDiff !== 0) return runDiff;
  const createdDiff = new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
  if (createdDiff !== 0) return createdDiff;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}
