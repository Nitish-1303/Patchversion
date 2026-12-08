import {
  DeliveryOperationLeaseError,
  DeliveryOperationTransitionError,
} from '../db/delivery-operation';
import { JobLeaseError, JobTransitionError } from '../db/job-queue';
import { DeliveryReservationInvariantError } from './delivery-errors';

/** Approved W1 job heartbeat interval (60s against 600s job TTL). */
export const JOB_HEARTBEAT_INTERVAL_MS = 60_000;
/** Safety margin before job lease expiry when retrying transient DB errors (120s). */
export const JOB_HEARTBEAT_SAFETY_MARGIN_MS = 120_000;
/** Retry interval after a transient job-lease renewal failure (15s). */
export const JOB_HEARTBEAT_TRANSIENT_RETRY_MS = 15_000;

/** Approved W1 operation heartbeat interval (45s against 180s operation lease). */
export const OPERATION_HEARTBEAT_INTERVAL_MS = 45_000;
/** Safety margin before operation lease expiry when retrying transient DB errors (45s). */
export const OPERATION_HEARTBEAT_SAFETY_MARGIN_MS = 45_000;
/** Retry interval after a transient operation-lease renewal failure (15s). */
export const OPERATION_HEARTBEAT_TRANSIENT_RETRY_MS = 15_000;

export function isDefinitiveJobLeaseLossError(err: unknown): boolean {
  if (err instanceof JobLeaseError || err instanceof JobTransitionError) {
    return true;
  }
  const code = (err as { code?: unknown })?.code;
  if (code === 'JOB_LEASE_ERROR' || code === 'JOB_TRANSITION_ERROR') {
    return true;
  }
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /Job .* not found/i.test(msg);
}

export function isDefinitiveOperationLeaseLossError(err: unknown): boolean {
  if (
    err instanceof DeliveryOperationLeaseError ||
    err instanceof DeliveryOperationTransitionError ||
    err instanceof DeliveryReservationInvariantError
  ) {
    return true;
  }
  const code = (err as { code?: unknown })?.code;
  if (
    code === 'DELIVERY_OPERATION_LEASE_HELD' ||
    code === 'DELIVERY_OPERATION_INVALID_TRANSITION' ||
    code === 'DELIVERY_RESERVATION_INVARIANT_VIOLATION'
  ) {
    return true;
  }
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /Delivery operation not found|Tenant .* not found|Finding .* not found|finding changed/i.test(
    msg,
  );
}

/**
 * PostgreSQL SQLSTATE classes that represent permanent schema/permission/constraint
 * errors rather than transient connectivity, timeout, or lock contention failures.
 */
export function isPermanentDatabaseError(err: unknown): boolean {
  const code = (err as { code?: unknown })?.code;
  if (typeof code !== 'string') return false;
  return /^(42|22|23|28)[0-9A-Z]{3}$/i.test(code);
}

export interface LeaseRenewalAttempt {
  /** min(intervalMs, time left until the safety deadline): bounds one renewal transaction. */
  timeoutMs: number;
  /** Aborted when the attempt is abandoned at the safety deadline. */
  signal: AbortSignal;
}

export interface LeaseHeartbeatOptions {
  intervalMs: number;
  leaseTtlMs: number;
  safetyMarginMs: number;
  transientRetryMs?: number;
  initialLeaseExpiresAtMs: number;
  controller?: AbortController;
  renew: (attempt: LeaseRenewalAttempt) => Promise<number | void>;
  isDefinitiveLoss: (err: unknown) => boolean;
  onLost?: (info: { definitive: boolean; error: unknown }) => void;
}

/**
 * Single-flight lease renewal loop with transient-error retry up to a strict
 * pre-expiry safety margin, AbortController signaling on ownership loss, and
 * clean in-flight draining on stop().
 */
export class LeaseHeartbeat {
  readonly controller: AbortController;
  private readonly intervalMs: number;
  private readonly leaseTtlMs: number;
  private readonly safetyMarginMs: number;
  private readonly transientRetryMs: number;
  private readonly renewFn: (attempt: LeaseRenewalAttempt) => Promise<number | void>;
  private readonly isDefinitiveLossFn: (err: unknown) => boolean;
  private readonly onLost?: (info: { definitive: boolean; error: unknown }) => void;

  private lastLeaseExpiresAtMs: number;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private deadlineTimer: ReturnType<typeof setTimeout> | null = null;
  private inFlight: Promise<void> | null = null;
  private started = false;
  private stopped = false;
  private lost = false;
  private definitiveLoss = false;
  private lossErr: unknown = null;
  private transientFailures = 0;

  constructor(options: LeaseHeartbeatOptions) {
    if (!Number.isFinite(options.intervalMs) || options.intervalMs <= 0) {
      throw new Error('LeaseHeartbeat intervalMs must be a positive finite number');
    }
    if (!Number.isFinite(options.leaseTtlMs) || options.leaseTtlMs <= 0) {
      throw new Error('LeaseHeartbeat leaseTtlMs must be a positive finite number');
    }
    if (!Number.isFinite(options.safetyMarginMs) || options.safetyMarginMs < 0) {
      throw new Error('LeaseHeartbeat safetyMarginMs must be a non-negative finite number');
    }

    this.intervalMs = options.intervalMs;
    this.leaseTtlMs = options.leaseTtlMs;
    this.safetyMarginMs = options.safetyMarginMs;
    this.transientRetryMs =
      options.transientRetryMs !== undefined &&
      Number.isFinite(options.transientRetryMs) &&
      options.transientRetryMs > 0
        ? options.transientRetryMs
        : Math.min(options.intervalMs, 15_000);
    this.lastLeaseExpiresAtMs = Number.isFinite(options.initialLeaseExpiresAtMs)
      ? options.initialLeaseExpiresAtMs
      : Date.now() + options.leaseTtlMs;
    this.controller = options.controller ?? new AbortController();
    this.renewFn = options.renew;
    this.isDefinitiveLossFn = options.isDefinitiveLoss;
    this.onLost = options.onLost;
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get isLost(): boolean {
    return this.lost;
  }

  get isDefinitiveLoss(): boolean {
    return this.definitiveLoss;
  }

  get lossError(): unknown {
    return this.lossErr;
  }

  get isRunning(): boolean {
    return this.started && !this.stopped && !this.lost;
  }

  get hasInFlightRenewal(): boolean {
    return this.inFlight !== null;
  }

  get consecutiveTransientFailures(): number {
    return this.transientFailures;
  }

  /** Monotonically record a newer lease expiry observed outside the heartbeat loop. */
  noteLeaseExpiresAt(expiresAtMs: number): void {
    if (Number.isFinite(expiresAtMs) && expiresAtMs > this.lastLeaseExpiresAtMs) {
      this.lastLeaseExpiresAtMs = expiresAtMs;
    }
  }

  start(): void {
    if (this.started || this.stopped || this.lost) return;
    this.started = true;
    const remainingMs = this.lastLeaseExpiresAtMs - Date.now();
    const initialDelay =
      remainingMs > this.safetyMarginMs
        ? Math.min(this.intervalMs, Math.max(1, remainingMs - this.safetyMarginMs))
        : 1;
    this.schedule(initialDelay);
  }

  /**
   * Executes one renewal attempt under strict single-flight protection.
   * Concurrent calls while a renewal is in-flight join the active promise.
   * If the attempt has not settled once the safety deadline passes, ownership is
   * definitively lost and waiters are released without waiting for renewFn().
   */
  triggerNow(): Promise<void> {
    if (this.stopped || this.lost) return Promise.resolve();
    if (this.inFlight) return this.inFlight;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const attempt = new AbortController();
    let releaseWaiters!: () => void;
    const abandoned = new Promise<void>((resolve) => {
      releaseWaiters = resolve;
    });
    this.armDeadlineWatchdog(() => {
      const err = new Error('Lease renewal did not settle before the safety deadline');
      attempt.abort(err);
      this.markLost(err, true);
      releaseWaiters();
    });
    const timeoutMs = Math.max(
      1,
      Math.min(this.intervalMs, this.lastLeaseExpiresAtMs - this.safetyMarginMs - Date.now()),
    );
    const run = (async () => {
      try {
        const returnedExpiryMs = await this.renewFn({ timeoutMs, signal: attempt.signal });
        // A renewal settling after loss can never restore ownership or re-arm timers.
        if (this.lost) return;
        this.transientFailures = 0;
        const candidateExpiryMs =
          typeof returnedExpiryMs === 'number' && Number.isFinite(returnedExpiryMs)
            ? returnedExpiryMs
            : Date.now() + this.leaseTtlMs;
        this.lastLeaseExpiresAtMs = Math.max(this.lastLeaseExpiresAtMs, candidateExpiryMs);

        const remainingMs = this.lastLeaseExpiresAtMs - Date.now();
        if (remainingMs <= this.safetyMarginMs) {
          this.markLost(
            new Error('Lease renewal completed inside or past safety margin'),
            false,
          );
          return;
        }
        if (!this.stopped) {
          const nextDelay = Math.min(
            this.intervalMs,
            Math.max(1, remainingMs - this.safetyMarginMs),
          );
          this.schedule(nextDelay);
        }
      } catch (err) {
        if (this.lost) return;
        if (this.isDefinitiveLossFn(err)) {
          this.markLost(err, true);
          return;
        }
        if (isPermanentDatabaseError(err)) {
          this.markLost(err, false);
          return;
        }
        this.transientFailures += 1;
        const remainingMs = this.lastLeaseExpiresAtMs - Date.now();
        if (remainingMs <= this.safetyMarginMs) {
          this.markLost(err, false);
          return;
        }
        // stop() suppresses retry scheduling, not fail-closed loss classification.
        if (this.stopped) return;
        const nextDelay = Math.min(
          this.transientRetryMs,
          Math.max(1, remainingMs - this.safetyMarginMs),
        );
        this.schedule(nextDelay);
      } finally {
        if (this.deadlineTimer) {
          clearTimeout(this.deadlineTimer);
          this.deadlineTimer = null;
        }
        this.inFlight = null;
      }
    })();
    const p = Promise.race([run, abandoned]);
    this.inFlight = p;
    return p;
  }

  /**
   * Cancels any scheduled timer and drains any currently in-flight renewal
   * before resolving; never waits past the safety deadline. Idempotent.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    await this.drain();
  }

  /**
   * Waits for any in-flight renewal to settle without stopping the loop, so the lease keeps
   * being renewed afterwards. Never waits past the safety deadline.
   */
  async drain(): Promise<void> {
    if (this.inFlight) {
      try {
        await this.inFlight;
      } catch {
        // Error classification happens inside triggerNow().
      }
    }
  }

  private schedule(delayMs: number): void {
    if (this.stopped || this.lost) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const handle = setTimeout(() => {
      this.timer = null;
      void this.triggerNow();
    }, Math.max(1, Math.floor(delayMs)));
    if (typeof handle === 'object' && handle !== null && 'unref' in handle) {
      (handle as { unref?: () => void }).unref?.();
    }
    this.timer = handle;
  }

  /** Fires once remaining lease time is strictly inside the safety margin; re-arms if the lease was extended meanwhile. */
  private armDeadlineWatchdog(onExpired: () => void): void {
    const handle = setTimeout(() => {
      this.deadlineTimer = null;
      if (Date.now() <= this.lastLeaseExpiresAtMs - this.safetyMarginMs) {
        this.armDeadlineWatchdog(onExpired);
        return;
      }
      onExpired();
    }, Math.max(1, Math.floor(this.lastLeaseExpiresAtMs - this.safetyMarginMs - Date.now()) + 1));
    if (typeof handle === 'object' && handle !== null && 'unref' in handle) {
      (handle as { unref?: () => void }).unref?.();
    }
    this.deadlineTimer = handle;
  }

  private markLost(err: unknown, definitive: boolean): void {
    if (this.lost) return;
    this.lost = true;
    this.definitiveLoss = definitive;
    this.lossErr = err;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.controller.signal.aborted) {
      this.controller.abort(err);
    }
    this.onLost?.({ definitive, error: err });
  }
}
