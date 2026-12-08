import crypto from 'crypto';
import path from 'path';
import { LeaseHeartbeat } from '../jobs/lease-heartbeat';
import {
  decideCleanup,
  decideIsolationAdmission,
  decideTermination,
  planGuestCreation,
  structurallyAcceptableClaim,
  validateCollectedOutputs,
  validateStagedInputs,
} from './isolation-contract';
import { BrokerClientError, BrokerOciRuntime } from './oci-broker-client';
import {
  OCI_GUEST_USER,
  parseWorkerRunRequest,
  type OciWorkerRunRequest,
} from './oci-guest-policy';
import {
  guestEnvironment,
  type OciCollectedFile,
  type OciCreateSpec,
  type OciWaitResult,
} from './oci-runtime';
import { isQualifiedIsolationActive } from './provider-adapter';

/**
 * Dedicated OCI worker. It is not imported by prove.ts or the web process.
 * It does not hold DOCKER_HOST, does not access docker.sock, and delegates all
 * runtime state, locking, and container lifecycle to RuntimeBrokerServer via BrokerOciRuntime.
 * A completed guest is still unqualified: isQualifiedIsolationActive() stays false.
 */

const FORBIDDEN_STATE_SEGMENTS = [
  'runs/lodash-4-migration',
  'runs/admitted-fixture-proof',
  'runs/local-fixture-execution',
  'runs/latest',
  'packages/site/public',
];

export const OCI_SHUTDOWN_WAIT_MS = 15_000;

export interface OciWorkerRunResult {
  status: 'refused' | 'failed' | 'cancelled' | 'completed';
  code: string;
  qualifiedIsolation: false;
  hostProcessFallback: false;
  executionProvenance: 'fixture-verified';
  runtimeName: string;
  guestStarted: boolean;
  workspaceMarkedClean: boolean;
  terminationAccepted: boolean;
  violations: string[];
  outputs: { relativePath: string; workerSha256: string; byteLength: number }[];
  exitCode: number | null;
  message: string;
}

export interface OciWorkerRunOptions {
  signal?: AbortSignal;
  capabilityToken?: string;
}

export interface WorkerShutdownReport {
  stillRunning: string[];
}

const DEFINITIVE_LEASE_LOSS_CODES = new Set([
  'EPOCH_STALE',
  'STALE_GENERATION',
  'LEASE_EXPIRED',
  'UNAUTHORIZED',
  'RUN_NOT_FOUND',
  'INVALID_SIGNATURE',
]);

function sha256(bytes: Buffer): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

export function assertOciStateDir(dir: string): string {
  const resolved = path.resolve(dir);
  const normalized = resolved.replace(/\\/g, '/').toLowerCase();
  for (const segment of FORBIDDEN_STATE_SEGMENTS) {
    if (normalized.includes(segment)) {
      throw new Error(`OCI worker state directory is refused: ${segment}`);
    }
  }
  return resolved;
}

function result(
  runtimeName: string,
  status: OciWorkerRunResult['status'],
  code: string,
  message: string,
  extra: Partial<Pick<OciWorkerRunResult, 'guestStarted' | 'workspaceMarkedClean' | 'terminationAccepted' | 'violations' | 'outputs' | 'exitCode'>> = {},
): OciWorkerRunResult {
  return {
    status,
    code,
    qualifiedIsolation: false,
    hostProcessFallback: false,
    executionProvenance: 'fixture-verified',
    runtimeName,
    guestStarted: extra.guestStarted ?? false,
    workspaceMarkedClean: extra.workspaceMarkedClean ?? false,
    terminationAccepted: extra.terminationAccepted ?? false,
    violations: extra.violations ?? [],
    outputs: extra.outputs ?? [],
    exitCode: extra.exitCode ?? null,
    message,
  };
}

async function waitForGuest(broker: BrokerOciRuntime, guestId: string, timeoutMs: number, signal: AbortSignal): Promise<OciWaitResult> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<OciWaitResult>((resolve) => {
    timer = setTimeout(() => resolve({ exitCode: null, timedOut: true, cancelled: false, reaped: false }), timeoutMs);
    timer.unref?.();
  });
  const aborted = new Promise<OciWaitResult>((resolve) => {
    if (signal.aborted) {
      resolve({ exitCode: null, timedOut: false, cancelled: true, reaped: false });
      return;
    }
    signal.addEventListener('abort', () => {
      resolve({ exitCode: null, timedOut: false, cancelled: true, reaped: false });
    }, { once: true });
  });
  try {
    return await Promise.race([broker.wait(guestId, timeoutMs, signal), timeout, aborted]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function isBrokerDefinitiveLoss(err: unknown): boolean {
  return err instanceof BrokerClientError && DEFINITIVE_LEASE_LOSS_CODES.has(err.code);
}

function normalizeRunOptions(signalOrOptions?: AbortSignal | OciWorkerRunOptions): OciWorkerRunOptions {
  if (!signalOrOptions) return {};
  if ('aborted' in signalOrOptions && typeof signalOrOptions.addEventListener === 'function') {
    return { signal: signalOrOptions };
  }
  return signalOrOptions as OciWorkerRunOptions;
}

export class OciWorker {
  readonly qualifiedIsolation = false as const;
  readonly hostProcessFallback = false as const;
  private readonly broker: BrokerOciRuntime;
  private readonly shutdownWaitMs: number;
  private readonly inFlight = new Set<string>();
  private readonly controllers = new Map<string, AbortController>();
  private shuttingDown = false;

  constructor(options: { broker?: BrokerOciRuntime; runtime?: BrokerOciRuntime; shutdownWaitMs?: number }) {
    const candidate = options.broker ?? options.runtime;
    if (!(candidate instanceof BrokerOciRuntime)) {
      throw new Error('OciWorker requires BrokerOciRuntime; direct Docker runtime ownership in the worker is retired.');
    }
    this.broker = candidate;
    this.shutdownWaitMs = options.shutdownWaitMs ?? OCI_SHUTDOWN_WAIT_MS;
  }

  async run(value: unknown, signalOrOptions?: AbortSignal | OciWorkerRunOptions): Promise<OciWorkerRunResult> {
    const runtimeName = this.broker.name;
    const opts = normalizeRunOptions(signalOrOptions);
    if (isQualifiedIsolationActive()) {
      return result(runtimeName, 'refused', 'QUALIFICATION_GATE_UNEXPECTED', 'The worker refuses to run while qualification is claimed.');
    }
    if (this.shuttingDown) {
      return result(runtimeName, 'refused', 'WORKER_STOPPED', 'The worker is shut down.');
    }
    const parsed = parseWorkerRunRequest(value);
    if (!parsed.ok) return result(runtimeName, 'refused', parsed.code, parsed.message);
    const request = parsed.request;
    if (this.inFlight.has(request.runId)) {
      return result(runtimeName, 'refused', 'DUPLICATE_RUN', 'This run id is already in use in this worker.');
    }
    if (!opts.capabilityToken || opts.capabilityToken.trim() === '') {
      return result(runtimeName, 'refused', 'CAPABILITY_MISSING', 'An Ed25519 admission capability is required.');
    }

    this.inFlight.add(request.runId);
    const controller = new AbortController();
    this.controllers.set(request.runId, controller);
    if (opts.signal?.aborted) controller.abort();
    else opts.signal?.addEventListener('abort', () => controller.abort(), { once: true });

    try {
      return await this.runTracked(request, opts.capabilityToken, runtimeName, controller);
    } finally {
      this.inFlight.delete(request.runId);
      this.controllers.delete(request.runId);
    }
  }

  private async runTracked(
    request: OciWorkerRunRequest,
    capabilityToken: string,
    runtimeName: string,
    controller: AbortController,
  ): Promise<OciWorkerRunResult> {
    if (this.shuttingDown) return this.stopped(runtimeName);

    const admission = decideIsolationAdmission({
      repositoryKind: request.repositoryKind,
      fixtureKey: request.fixtureKey,
    });
    if (!admission.admitted) {
      return result(runtimeName, 'refused', 'ADMISSION_REFUSED', admission.reason);
    }

    const probe = await this.broker.probe(request.expectedImageDigest);
    if (this.shuttingDown) return this.stopped(runtimeName);
    if (!probe.available || !probe.acceptableDaemon) {
      return result(runtimeName, 'refused', 'RUNTIME_UNAVAILABLE', 'The OCI runtime is unavailable.');
    }
    if (!probe.healthy) {
      if (probe.daemonMode === 'rootless' && probe.message === 'The local image digest does not match the pin.') {
        return result(runtimeName, 'refused', 'IMAGE_DIGEST_MISMATCH', 'The runtime image digest does not match the pin.');
      }
      return result(runtimeName, 'refused', 'RUNTIME_UNHEALTHY', 'The OCI runtime is unhealthy.');
    }
    if (probe.imageDigest !== request.expectedImageDigest) {
      return result(runtimeName, 'refused', 'IMAGE_DIGEST_MISMATCH', 'The runtime image digest does not match the pin.');
    }

    for (const input of request.inputs) {
      if (sha256(input.bytes) !== input.sha256) {
        return result(runtimeName, 'refused', 'INPUT_HASH_MISMATCH', 'An input hash does not match the worker recomputation.');
      }
    }
    const staged = validateStagedInputs(request.inputs.map((input) => ({
      relativePath: input.relativePath,
      sha256: sha256(input.bytes),
      byteLength: input.bytes.length,
      isSymlink: false,
    })));
    if (!staged.accepted) {
      return result(runtimeName, 'refused', 'INPUT_REJECTED', 'Staged inputs were refused.', {
        violations: staged.violations.map((item) => item.code),
      });
    }

    const claim = {
      ...structurallyAcceptableClaim(probe.imageDigest),
      imageDigest: probe.imageDigest,
      expectedImageDigest: request.expectedImageDigest,
      env: guestEnvironment(),
      limits: request.limits,
    };
    const plan = planGuestCreation({ runId: request.runId, admission, claim });
    if (!plan.accepted) {
      return result(runtimeName, 'refused', 'CONTRACT_REJECTED', 'The isolation contract refused the guest.', {
        violations: plan.violations.map((item) => item.code),
      });
    }

    // Acquire broker-fenced ownership.
    let leaseExpiresAt: number;
    try {
      const acquired = await this.broker.acquireRun(capabilityToken);
      leaseExpiresAt = acquired.leaseExpiresAt;
    } catch (err) {
      if (err instanceof BrokerClientError) {
        const status = err.code === 'DUPLICATE_RUN' || err.code === 'REPLAY' || err.code === 'UNAUTHORIZED' || err.code === 'INVALID_SIGNATURE' || err.code === 'CAPABILITY_EXPIRED'
          ? 'refused'
          : 'failed';
        return result(runtimeName, status, err.code, err.message);
      }
      throw err;
    }

    const leaseTtlMs = Math.max(1_000, leaseExpiresAt - Date.now());
    const heartbeat = new LeaseHeartbeat({
      intervalMs: Math.max(200, Math.floor(leaseTtlMs / 3)),
      leaseTtlMs,
      safetyMarginMs: Math.min(5_000, Math.max(100, Math.floor(leaseTtlMs / 4))),
      transientRetryMs: Math.min(2_000, Math.max(100, Math.floor(leaseTtlMs / 6))),
      initialLeaseExpiresAtMs: leaseExpiresAt,
      renew: async () => {
        const renewed = await this.broker.renewLease(request.runId);
        return renewed.leaseExpiresAt;
      },
      isDefinitiveLoss: isBrokerDefinitiveLoss,
      onLost: ({ error }) => {
        controller.abort(error);
      },
    });
    heartbeat.start();

    let guestId: string | null = null;
    try {
      if (this.shuttingDown || controller.signal.aborted) {
        const stop = await this.safeStop(request.runId, 'cancelled', 'cancelled', null);
        return result(
          runtimeName,
          this.shuttingDown ? 'refused' : 'cancelled',
          this.shuttingDown ? 'WORKER_STOPPED' : 'CANCELLED',
          this.shuttingDown ? 'The worker is shut down.' : 'The run was cancelled before guest creation.',
          {
            guestStarted: false,
            terminationAccepted: stop.terminationAccepted,
            workspaceMarkedClean: stop.workspaceMarkedClean,
          },
        );
      }

      const created = await this.broker.create(this.createSpec(request));
      guestId = created.guestId;

      if (heartbeat.isLost) {
        return this.leaseLostResult(runtimeName, heartbeat.lossError, true);
      }

      if (this.shuttingDown || controller.signal.aborted) {
        return await this.finishStopped(
          request,
          'cancelled',
          this.shuttingDown ? 'WORKER_STOPPED' : 'CANCELLED',
          this.shuttingDown ? 'refused' : 'cancelled',
          null,
          [],
          heartbeat,
        );
      }

      const waited = await waitForGuest(this.broker, guestId, request.limits.timeoutMs, controller.signal);
      if (heartbeat.isLost) {
        return this.leaseLostResult(runtimeName, heartbeat.lossError, true);
      }

      if (waited.timedOut || waited.cancelled || controller.signal.aborted) {
        return await this.finishStopped(
          request,
          waited.timedOut ? 'timeout' : 'cancelled',
          waited.timedOut ? 'TIMED_OUT' : (this.shuttingDown ? 'WORKER_STOPPED' : 'CANCELLED'),
          waited.timedOut ? 'failed' : (this.shuttingDown ? 'refused' : 'cancelled'),
          null,
          [],
          heartbeat,
        );
      }
      if (!waited.reaped && !waited.outputsReady) {
        return await this.finishStopped(
          request,
          'failed',
          'TERMINATION_FAILED',
          'failed',
          null,
          [],
          heartbeat,
        );
      }

      const collected = await this.collectOutputs(guestId, request.outputPaths, heartbeat);
      if (heartbeat.isLost) {
        return this.leaseLostResult(runtimeName, heartbeat.lossError, true);
      }
      if (!collected.ok) {
        const finished = await this.finishStopped(request, 'failed', 'OUTPUT_REJECTED', 'failed', collected.exitCode, [], heartbeat);
        return { ...finished, violations: collected.violations, exitCode: collected.exitCode };
      }
      const effectiveExitCode = collected.exitCode ?? waited.exitCode;
      if (effectiveExitCode !== 0) {
        return await this.finishStopped(request, 'failed', 'PROBE_FAILED', 'failed', effectiveExitCode, collected.outputs, heartbeat);
      }
      return await this.finishStopped(request, 'completed', 'COMPLETED', 'completed', effectiveExitCode, collected.outputs, heartbeat);
    } catch (err) {
      if (heartbeat.isLost || isBrokerDefinitiveLoss(err)) {
        return this.leaseLostResult(runtimeName, err, guestId !== null);
      }
      if (err instanceof BrokerClientError) {
        if (err.code === 'CREATE_UNSETTLED') {
          return result(runtimeName, 'failed', 'CREATE_UNSETTLED', err.message, {
            guestStarted: false,
            terminationAccepted: false,
            workspaceMarkedClean: false,
          });
        }
        if (err.code === 'STAGING_FAILED' || err.code === 'WORKSPACE_UNAVAILABLE') {
          return result(runtimeName, 'failed', err.code, err.message, {
            guestStarted: true,
            terminationAccepted: true,
            workspaceMarkedClean: true,
          });
        }
        return result(runtimeName, 'failed', err.code, err.message, {
          guestStarted: guestId !== null,
          terminationAccepted: false,
          workspaceMarkedClean: false,
        });
      }
      return result(runtimeName, 'failed', 'WORKER_ERROR', err instanceof Error ? err.message : 'OCI worker failed.', {
        guestStarted: guestId !== null,
        terminationAccepted: false,
        workspaceMarkedClean: false,
      });
    } finally {
      await heartbeat.stop();
    }
  }

  private leaseLostResult(runtimeName: string, err: unknown, guestStarted: boolean): OciWorkerRunResult {
    const code = err instanceof BrokerClientError ? err.code : 'LEASE_LOST';
    const message = err instanceof Error ? err.message : 'Worker lease was lost or superseded.';
    return result(runtimeName, 'failed', code, message, {
      guestStarted,
      terminationAccepted: false,
      workspaceMarkedClean: false,
    });
  }

  private async safeStop(
    runId: string,
    reason: 'completed' | 'failed' | 'cancelled' | 'timeout',
    pendingOutcome: 'completed' | 'failed' | 'cancelled',
    exitCode: number | null,
    outputs: OciWorkerRunResult['outputs'] = [],
  ): Promise<{ terminationAccepted: boolean; workspaceMarkedClean: boolean; code?: string; message?: string }> {
    try {
      const stopped = await this.broker.stopAndCleanup(runId, {
        reason,
        pendingOutcome,
        exitCode,
        outputs,
      });
      return {
        terminationAccepted: stopped.terminationAccepted,
        workspaceMarkedClean: stopped.workspaceMarkedClean,
      };
    } catch (err) {
      return {
        terminationAccepted: false,
        workspaceMarkedClean: false,
        code: err instanceof BrokerClientError ? err.code : 'CLEANUP_FAILED',
        message: err instanceof Error ? err.message : 'Cleanup failed.',
      };
    }
  }

  private async finishStopped(
    request: OciWorkerRunRequest,
    reason: 'completed' | 'failed' | 'cancelled' | 'timeout',
    code: string,
    status: 'refused' | 'failed' | 'cancelled' | 'completed',
    exitCode: number | null,
    outputs: OciWorkerRunResult['outputs'],
    heartbeat: LeaseHeartbeat,
  ): Promise<OciWorkerRunResult> {
    if (heartbeat.isLost) {
      return this.leaseLostResult(this.broker.name, heartbeat.lossError, true);
    }
    const pendingOutcome = status === 'completed' ? 'completed' : status === 'cancelled' || status === 'refused' ? 'cancelled' : 'failed';
    const stopped = await this.safeStop(request.runId, reason, pendingOutcome, exitCode, outputs);
    if (!stopped.terminationAccepted) {
      if (stopped.code && DEFINITIVE_LEASE_LOSS_CODES.has(stopped.code)) {
        return result(this.broker.name, 'failed', stopped.code, stopped.message ?? 'Lease lost during cleanup.', {
          guestStarted: true,
          terminationAccepted: false,
          workspaceMarkedClean: false,
        });
      }
      return result(this.broker.name, 'failed', stopped.code ?? 'CLEANUP_FAILED', stopped.message ?? 'Guest cleanup failed.', {
        guestStarted: true,
        terminationAccepted: false,
        workspaceMarkedClean: false,
      });
    }
    const cleanup = decideCleanup({
      workspaceGone: stopped.workspaceMarkedClean,
      cleanupError: !stopped.workspaceMarkedClean,
    });
    const termination = decideTermination({
      reason: reason === 'timeout' ? 'timeout' : 'cancel',
      guestReaped: stopped.terminationAccepted,
    });
    return result(
      this.broker.name,
      cleanup.accepted ? status : 'failed',
      cleanup.accepted ? code : 'CLEANUP_FAILED',
      cleanup.accepted ? 'Guest stopped via runtime broker. Isolation is not qualified.' : 'Guest cleanup failed.',
      {
        guestStarted: true,
        terminationAccepted: termination.accepted,
        workspaceMarkedClean: cleanup.workspaceMarkedClean,
        outputs: status === 'completed' || code === 'PROBE_FAILED' ? outputs : [],
        exitCode,
      },
    );
  }

  private stopped(runtimeName: string): OciWorkerRunResult {
    return result(runtimeName, 'refused', 'WORKER_STOPPED', 'The worker is shut down.');
  }

  private createSpec(request: OciWorkerRunRequest): OciCreateSpec {
    return {
      runId: request.runId,
      imageDigest: request.expectedImageDigest,
      command: request.command,
      env: guestEnvironment(),
      limits: request.limits,
      inputs: request.inputs.map((input) => ({ relativePath: input.relativePath, bytes: input.bytes })),
      network: 'none',
      readOnlyRoot: true,
      user: OCI_GUEST_USER,
      capDrop: 'ALL',
      seccomp: 'default',
      hostMounts: [],
    };
  }

  private async collectOutputs(
    guestId: string,
    outputPaths: readonly string[],
    heartbeat: LeaseHeartbeat,
  ): Promise<{ ok: true; outputs: OciWorkerRunResult['outputs']; exitCode: number | null } | { ok: false; violations: string[]; exitCode: number | null }> {
    const collected = await this.broker.collect(guestId, outputPaths, () => {
      if (heartbeat.isLost) {
        throw heartbeat.lossError instanceof Error ? heartbeat.lossError : new BrokerClientError('LEASE_LOST', 'Worker lease lost.');
      }
    });
    const files = collected.files;
    if (files.length !== outputPaths.length || files.some((file, index) => file.relativePath !== outputPaths[index])) {
      return { ok: false, violations: ['OUTPUT_UNEXPECTED'], exitCode: collected.exitCode };
    }
    const described = files.map((file) => describeCollectedFile(file));
    const checked = validateCollectedOutputs(described.map((file) => file.collected));
    if (!checked.accepted) {
      return { ok: false, violations: checked.violations.map((item) => item.code), exitCode: collected.exitCode };
    }
    return { ok: true, outputs: described.map((file) => file.summary), exitCode: collected.exitCode };
  }

  async recoverStatus(runId: string) {
    return this.broker.recoverStatus(runId);
  }

  async shutdown(): Promise<WorkerShutdownReport> {
    this.shuttingDown = true;
    for (const controller of this.controllers.values()) controller.abort();
    const deadline = Date.now() + this.shutdownWaitMs;
    while (this.inFlight.size > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return { stillRunning: [...this.inFlight] };
  }
}

function describeCollectedFile(file: OciCollectedFile): {
  collected: { relativePath: string; kind: 'file' | 'symlink' | 'directory'; sha256: string | null; workerSha256: string | null; symlinkTarget?: string | null };
  summary: { relativePath: string; workerSha256: string; byteLength: number };
} {
  if (file.kind === 'file' && file.bytes) {
    const workerSha256 = sha256(file.bytes);
    return {
      collected: {
        relativePath: file.relativePath,
        kind: 'file',
        sha256: file.guestSha256 ?? workerSha256,
        workerSha256,
      },
      summary: { relativePath: file.relativePath, workerSha256, byteLength: file.bytes.length },
    };
  }
  const kind = file.kind === 'symlink' || file.kind === 'directory' ? file.kind : 'file';
  return {
    collected: {
      relativePath: file.relativePath,
      kind,
      sha256: null,
      workerSha256: null,
      symlinkTarget: file.symlinkTarget ?? null,
    },
    summary: { relativePath: file.relativePath, workerSha256: '', byteLength: 0 },
  };
}
