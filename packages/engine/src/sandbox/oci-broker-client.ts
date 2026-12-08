import crypto from 'crypto';
import net from 'net';
import {
  canonicalAcquireSigningPayload,
  canonicalFencedRpcSigningPayload,
  generateEd25519KeyPair,
  loadWorkerEd25519KeyPair,
  signWorkerRpcPayload,
  type Ed25519KeyPair,
} from './oci-broker-auth';
import type {
  BrokerCollectedOutputDto,
  BrokerRpcRequest,
  BrokerRpcResponse,
  BrokerRunState,
  TerminalOutcome,
} from './oci-broker-protocol';
import { controlPlaneSecretNames } from './oci-guest-policy';
import type {
  GuestLookup,
  OciCollectedFile,
  OciCollectedResult,
  OciCreateOptions,
  OciCreateSpec,
  OciRuntime,
  OciRuntimeProbe,
  OciWaitResult,
} from './oci-runtime';

/**
 * Worker-side RPC adapter for tpb-runtime-broker.
 * Workers using BrokerOciRuntime never hold DOCKER_HOST, never open docker.sock,
 * and never invoke the Docker CLI directly.
 */

export class BrokerClientError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'BrokerClientError';
  }
}

interface RunSession {
  runId: string;
  brokerEpoch: number;
  brokerGen: number;
  leaseExpiresAt: number;
  seq: number;
  leaseSeq: number;
  guestId: string | null;
}

export interface BrokerOciRuntimeOptions {
  socketPath: string;
  workerKeyPair?: Ed25519KeyPair;
  workerKeyFile?: string;
  rpcTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export class BrokerOciRuntime implements OciRuntime {
  readonly name = 'broker-oci-runtime';
  readonly workerKeyPair: Ed25519KeyPair;
  private readonly socketPath: string;
  private readonly rpcTimeoutMs: number;
  private readonly sessionsByRunId = new Map<string, RunSession>();
  private readonly runIdByGuestId = new Map<string, string>();

  constructor(options: BrokerOciRuntimeOptions) {
    const env = options.env ?? process.env;
    if (typeof env.DOCKER_HOST === 'string' && env.DOCKER_HOST.trim() !== '') {
      throw new BrokerClientError('DOCKER_HOST_FORBIDDEN', 'Worker processes must not hold DOCKER_HOST.');
    }
    const secrets = controlPlaneSecretNames(env);
    if (secrets.length > 0) {
      throw new BrokerClientError(
        'CONTROL_PLANE_SECRETS_FORBIDDEN',
        `Worker processes must not hold control-plane secrets: ${secrets.join(',')}`,
      );
    }
    this.socketPath = options.socketPath;
    const keyFile = options.workerKeyFile ?? (typeof env.TPB_WORKER_KEY_FILE === 'string' && env.TPB_WORKER_KEY_FILE.trim() !== '' ? env.TPB_WORKER_KEY_FILE.trim() : undefined);
    if (options.workerKeyPair && keyFile) {
      throw new BrokerClientError('WORKER_KEY_CONFLICT', 'Specify either workerKeyPair or workerKeyFile/TPB_WORKER_KEY_FILE, not both.');
    }
    this.workerKeyPair = options.workerKeyPair ?? (keyFile ? loadWorkerEd25519KeyPair(keyFile) : generateEd25519KeyPair());
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? 30_000;
  }

  get workerPublicKey(): string {
    return this.workerKeyPair.publicKeyBase64Url;
  }

  getSession(runId: string): Readonly<RunSession> | null {
    return this.sessionsByRunId.get(runId) ?? null;
  }

  private sendRpc(request: BrokerRpcRequest, timeoutMs = this.rpcTimeoutMs): Promise<BrokerRpcResponse> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const client = net.connect(this.socketPath);
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        client.destroy();
        reject(new BrokerClientError('RPC_TIMEOUT', 'Timed out waiting for runtime broker RPC response.'));
      }, timeoutMs);
      timer.unref?.();

      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        client.destroy();
        fn();
      };

      let buf = '';
      client.once('connect', () => {
        client.write(`${JSON.stringify(request)}\n`);
      });
      client.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        const nl = buf.indexOf('\n');
        if (nl >= 0) {
          const line = buf.slice(0, nl);
          finish(() => {
            try {
              resolve(JSON.parse(line) as BrokerRpcResponse);
            } catch {
              reject(new BrokerClientError('RPC_MALFORMED', 'Broker returned malformed JSON.'));
            }
          });
        }
      });
      client.on('error', (err) => {
        finish(() => reject(new BrokerClientError('BROKER_UNAVAILABLE', err.message)));
      });
      client.on('close', () => {
        finish(() => reject(new BrokerClientError('BROKER_CLOSED', 'Broker closed connection before responding.')));
      });
    });
  }

  private signFenced<T extends Exclude<BrokerRpcRequest, { method: 'probe' } | { method: 'acquire_run' }>>(
    session: RunSession,
    build: (header: { runId: string; brokerEpoch: number; brokerGen: number; seq: number; opId: string; workerSignature: string }) => T,
    useLeaseChannel = false,
  ): T {
    const seq = useLeaseChannel ? (session.leaseSeq += 1) : (session.seq += 1);
    const opId = `op-${session.runId}-${useLeaseChannel ? 'l' : 'o'}${seq}-${crypto.randomBytes(4).toString('hex')}`;
    const draft = build({
      runId: session.runId,
      brokerEpoch: session.brokerEpoch,
      brokerGen: session.brokerGen,
      seq,
      opId,
      workerSignature: '',
    });
    const payload = canonicalFencedRpcSigningPayload(draft);
    draft.workerSignature = signWorkerRpcPayload(payload, this.workerKeyPair.privateKeyPem);
    return draft;
  }

  private resolveRunId(guestIdOrRunId: string): string {
    return this.runIdByGuestId.get(guestIdOrRunId) ?? guestIdOrRunId;
  }

  async probe(expectedImageDigest: string): Promise<OciRuntimeProbe> {
    try {
      const res = await this.sendRpc({ method: 'probe', expectedImageDigest });
      if (!res.ok || res.method !== 'probe') {
        return {
          available: false,
          healthy: false,
          daemonMode: 'absent',
          acceptableDaemon: false,
          imageDigest: null,
          message: !res.ok ? res.message : 'Broker probe failed.',
        };
      }
      return res.probe;
    } catch (err) {
      return {
        available: false,
        healthy: false,
        daemonMode: 'absent',
        acceptableDaemon: false,
        imageDigest: null,
        message: err instanceof Error ? err.message : 'Broker unavailable.',
      };
    }
  }

  async acquireRun(capabilityToken: string): Promise<{
    runId: string;
    brokerEpoch: number;
    brokerGen: number;
    leaseExpiresAt: number;
  }> {
    const ts = Date.now();
    const payload = canonicalAcquireSigningPayload(capabilityToken, ts);
    const workerSignature = signWorkerRpcPayload(payload, this.workerKeyPair.privateKeyPem);
    const res = await this.sendRpc({
      method: 'acquire_run',
      capabilityToken,
      workerSignature,
      ts,
    });
    if (!res.ok || res.method !== 'acquire_run') {
      throw new BrokerClientError(!res.ok ? res.code : 'ACQUIRE_FAILED', !res.ok ? res.message : 'Broker acquire_run failed.');
    }
    this.sessionsByRunId.set(res.runId, {
      runId: res.runId,
      brokerEpoch: res.brokerEpoch,
      brokerGen: res.brokerGen,
      leaseExpiresAt: res.leaseExpiresAt,
      seq: 0,
      leaseSeq: 0,
      guestId: null,
    });
    return {
      runId: res.runId,
      brokerEpoch: res.brokerEpoch,
      brokerGen: res.brokerGen,
      leaseExpiresAt: res.leaseExpiresAt,
    };
  }

  async renewLease(runId: string): Promise<{ leaseExpiresAt: number }> {
    const session = this.sessionsByRunId.get(runId);
    if (!session) throw new BrokerClientError('RUN_NOT_ACQUIRED', 'Run session was not acquired.');
    const req = this.signFenced(session, (h) => ({ ...h, method: 'renew_lease' }), true);
    const res = await this.sendRpc(req);
    if (!res.ok || res.method !== 'renew_lease') {
      throw new BrokerClientError(!res.ok ? res.code : 'RENEW_FAILED', !res.ok ? res.message : 'Lease renewal failed.');
    }
    session.leaseExpiresAt = res.leaseExpiresAt;
    return { leaseExpiresAt: res.leaseExpiresAt };
  }

  async create(spec: OciCreateSpec, options?: OciCreateOptions): Promise<{ guestId: string }> {
    const session = this.sessionsByRunId.get(spec.runId);
    if (!session) {
      throw new BrokerClientError('RUN_NOT_ACQUIRED', 'Run session must be acquired before create.');
    }
    options?.beforeCreateSpawn?.();
    options?.assertStillOwner?.();
    const inputs = spec.inputs.map((item) => ({
      relativePath: item.relativePath,
      sha256: crypto.createHash('sha256').update(item.bytes).digest('hex'),
      base64: item.bytes.toString('base64'),
    }));
    const req = this.signFenced(session, (h) => ({ ...h, method: 'create', inputs }));
    const res = await this.sendRpc(req, Math.max(this.rpcTimeoutMs, spec.limits.timeoutMs + 15_000));
    if (!res.ok || res.method !== 'create') {
      throw new BrokerClientError(!res.ok ? res.code : 'CREATE_FAILED', !res.ok ? res.message : 'Broker create failed.');
    }
    session.guestId = res.guestId;
    this.runIdByGuestId.set(res.guestId, spec.runId);
    return { guestId: res.guestId };
  }

  async wait(guestId: string, timeoutMs: number, signal: AbortSignal): Promise<OciWaitResult> {
    if (signal.aborted) {
      return { exitCode: null, timedOut: false, cancelled: true, reaped: false };
    }
    const runId = this.resolveRunId(guestId);
    const session = this.sessionsByRunId.get(runId);
    if (!session) {
      throw new BrokerClientError('RUN_NOT_ACQUIRED', 'Run session not found for wait.');
    }
    const req = this.signFenced(session, (h) => ({ ...h, method: 'wait', timeoutMs }));
    const abortedPromise = new Promise<OciWaitResult>((resolve) => {
      signal.addEventListener(
        'abort',
        () => resolve({ exitCode: null, timedOut: false, cancelled: true, reaped: false }),
        { once: true },
      );
    });
    const rpcPromise = this.sendRpc(req, timeoutMs + 15_000).then((res): OciWaitResult => {
      if (!res.ok || res.method !== 'wait') {
        throw new BrokerClientError(!res.ok ? res.code : 'WAIT_FAILED', !res.ok ? res.message : 'Broker wait failed.');
      }
      return {
        exitCode: res.exitCode,
        timedOut: res.timedOut,
        cancelled: res.cancelled,
        reaped: res.reaped,
        outputsReady: res.outputsReady,
      };
    });
    return Promise.race([rpcPromise, abortedPromise]);
  }

  async collect(
    guestId: string,
    relativePaths: readonly string[],
    assertStillOwner: () => void,
  ): Promise<OciCollectedResult> {
    assertStillOwner();
    const runId = this.resolveRunId(guestId);
    const session = this.sessionsByRunId.get(runId);
    if (!session) {
      throw new BrokerClientError('RUN_NOT_ACQUIRED', 'Run session not found for collect.');
    }
    const req = this.signFenced(session, (h) => ({ ...h, method: 'collect', outputPaths: [...relativePaths] }));
    const res = await this.sendRpc(req);
    if (!res.ok || res.method !== 'collect') {
      throw new BrokerClientError(!res.ok ? res.code : 'COLLECT_FAILED', !res.ok ? res.message : 'Broker collect failed.');
    }
    const files: OciCollectedFile[] = res.files.map((item: BrokerCollectedOutputDto) => ({
      relativePath: item.relativePath,
      kind: item.kind,
      bytes: item.base64 !== undefined ? Buffer.from(item.base64, 'base64') : undefined,
      symlinkTarget: item.symlinkTarget,
      guestSha256: item.guestSha256,
    }));
    return { files, exitCode: res.exitCode };
  }

  async stopAndCleanup(
    runId: string,
    params: {
      reason: 'completed' | 'failed' | 'cancelled' | 'timeout';
      pendingOutcome: 'completed' | 'failed' | 'cancelled';
      exitCode: number | null;
      outputs?: { relativePath: string; workerSha256: string; byteLength: number }[];
    },
  ): Promise<{
    terminalOutcome: TerminalOutcome;
    state: BrokerRunState;
    terminationAccepted: boolean;
    workspaceMarkedClean: boolean;
  }> {
    const session = this.sessionsByRunId.get(runId);
    if (!session) {
      throw new BrokerClientError('RUN_NOT_ACQUIRED', 'Run session not found for stop_and_cleanup.');
    }
    const req = this.signFenced(session, (h) => ({
      ...h,
      method: 'stop_and_cleanup',
      reason: params.reason,
      pendingOutcome: params.pendingOutcome,
      exitCode: params.exitCode,
      outputs: params.outputs,
    }));
    const res = await this.sendRpc(req);
    if (!res.ok || res.method !== 'stop_and_cleanup') {
      throw new BrokerClientError(!res.ok ? res.code : 'CLEANUP_FAILED', !res.ok ? res.message : 'Broker stop_and_cleanup failed.');
    }
    return {
      terminalOutcome: res.terminalOutcome,
      state: res.state,
      terminationAccepted: res.terminationAccepted,
      workspaceMarkedClean: res.workspaceMarkedClean,
    };
  }

  async recoverStatus(runId: string): Promise<{
    state: BrokerRunState;
    terminalOutcome: TerminalOutcome | null;
    guestId: string | null;
    daemonCreateUnproven: boolean;
  }> {
    const session = this.sessionsByRunId.get(runId);
    if (!session) {
      throw new BrokerClientError('RUN_NOT_ACQUIRED', 'Run session not found for recover_status.');
    }
    const req = this.signFenced(session, (h) => ({ ...h, method: 'recover_status' }));
    const res = await this.sendRpc(req);
    if (!res.ok || res.method !== 'recover_status') {
      throw new BrokerClientError(!res.ok ? res.code : 'RECOVER_FAILED', !res.ok ? res.message : 'Broker recover_status failed.');
    }
    return {
      state: res.state,
      terminalOutcome: res.terminalOutcome,
      guestId: res.guestId,
      daemonCreateUnproven: res.daemonCreateUnproven,
    };
  }

  async kill(guestId: string): Promise<{ reaped: boolean }> {
    const runId = this.resolveRunId(guestId);
    try {
      const stopped = await this.stopAndCleanup(runId, {
        reason: 'cancelled',
        pendingOutcome: 'cancelled',
        exitCode: null,
      });
      return { reaped: stopped.terminationAccepted };
    } catch {
      return { reaped: false };
    }
  }

  async remove(guestId: string): Promise<{ removed: boolean }> {
    const runId = this.resolveRunId(guestId);
    try {
      const status = await this.recoverStatus(runId);
      return { removed: status.terminalOutcome !== null && status.state === 'workspace_cleaned' };
    } catch {
      return { removed: false };
    }
  }

  async lookupGuest(guestId: string): Promise<GuestLookup> {
    const runId = this.resolveRunId(guestId);
    try {
      const status = await this.recoverStatus(runId);
      if (status.state === 'running' || status.state === 'collect_dispatched' || status.state === 'stop_dispatched') {
        return 'present';
      }
      if (status.state === 'workspace_cleaned' || status.terminalOutcome !== null) {
        return 'absent';
      }
      return 'unknown';
    } catch {
      return 'unknown';
    }
  }
}
