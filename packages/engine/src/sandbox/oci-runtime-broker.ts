import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import path from 'path';
import {
  canonicalAcquireSigningPayload,
  canonicalFencedRpcSigningPayload,
  verifyAdmissionCapability,
  verifyWorkerRpcSignature,
} from './oci-broker-auth';
import { readLinuxSocketPeerCred, type PeerCredReader, type PeerCredentials } from './oci-broker-peercred';
import {
  BROKER_DEFAULT_LEASE_TTL_MS,
  BROKER_LABEL_EPOCH,
  BROKER_LABEL_GEN,
  BROKER_LABEL_RUN_ID,
  BROKER_MAX_RPC_FRAME_BYTES,
  parseBrokerRpcRequest,
  validateBrokerStagedInputs,
  type BrokerCollectedOutputDto,
  type BrokerErrorResponse,
  type BrokerRpcRequest,
  type BrokerRpcResponse,
} from './oci-broker-protocol';
import {
  BrokerEpochSupersededError,
  BrokerStoreRejectionError,
  RuntimeBrokerStore,
  type BrokerRunRecord,
} from './oci-broker-store';
import { OCI_GUEST_USER } from './oci-guest-policy';
import { acquireOciRecordLock, type OciHeldLock } from './oci-kernel-lock';
import {
  guestEnvironment,
  OciGuestError,
  type OciCreateSpec,
  type OciRuntime,
} from './oci-runtime';
import { assertOciStateFilesystem } from './oci-state-filesystem';
import { assertOciStateDir } from './oci-worker';

/**
 * Dedicated Runtime Broker (tpb-runtime-broker).
 * Sole owner of the rootless Docker socket, SQLite WAL state, epoch/gen fencing,
 * late-create quarantine, and periodic label sweeping.
 */

export class BrokerLockIdentityLostError extends Error {
  readonly code = 'BROKER_LOCK_IDENTITY_LOST' as const;

  constructor(message = 'Broker lock path identity no longer matches.') {
    super(message);
    this.name = 'BrokerLockIdentityLostError';
  }
}

export function validateAllowedWorkerUidsList(
  uids: readonly number[],
  brokerUid?: number,
  allowSameUidCooperativeMode = false,
): number[] {
  if (!Array.isArray(uids) || uids.length === 0) {
    throw new Error('ALLOWED_WORKER_UIDS_REQUIRED: allowedWorkerUids must be a non-empty list.');
  }
  const seen = new Set<number>();
  const normalized: number[] = [];
  for (const uid of uids) {
    if (typeof uid !== 'number' || !Number.isSafeInteger(uid) || uid < 0) {
      throw new Error('ALLOWED_WORKER_UIDS_MALFORMED: worker UID must be a non-negative integer.');
    }
    if (uid === 0) {
      throw new Error('ROOT_WORKER_UID_FORBIDDEN: root UID 0 cannot be allowlisted as a worker.');
    }
    if (!allowSameUidCooperativeMode && brokerUid !== undefined && uid === brokerUid) {
      throw new Error('BROKER_UID_IN_ALLOWLIST: broker UID cannot be included in strict allowedWorkerUids.');
    }
    if (seen.has(uid)) {
      throw new Error(`ALLOWED_WORKER_UIDS_DUPLICATE: duplicate worker UID ${uid}.`);
    }
    seen.add(uid);
    normalized.push(uid);
  }
  return normalized;
}

export function parseAllowedWorkerUidsStrict(
  raw: string | undefined,
  brokerUid?: number,
  allowSameUidCooperativeMode = false,
): number[] {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new Error('ALLOWED_WORKER_UIDS_REQUIRED: TPB_BROKER_ALLOWED_WORKER_UIDS must be set and non-empty.');
  }
  const tokens = raw.split(',');
  const parsed: number[] = [];
  for (const token of tokens) {
    const trimmed = token.trim();
    if (trimmed === '') {
      throw new Error('ALLOWED_WORKER_UIDS_EMPTY_ENTRY: empty entry in TPB_BROKER_ALLOWED_WORKER_UIDS.');
    }
    if (!/^[0-9]+$/.test(trimmed)) {
      throw new Error(`ALLOWED_WORKER_UIDS_MALFORMED: invalid UID token "${trimmed}".`);
    }
    parsed.push(Number(trimmed));
  }
  return validateAllowedWorkerUidsList(parsed, brokerUid, allowSameUidCooperativeMode);
}

export function validateSocketGroupGidNumber(gid: unknown): number {
  if (typeof gid !== 'number' || !Number.isSafeInteger(gid) || gid < 0) {
    throw new Error('SOCKET_GID_INVALID: socketGroupGid must be a positive integer.');
  }
  if (gid === 0) {
    throw new Error('ROOT_SOCKET_GID_FORBIDDEN: socketGroupGid 0 (root group) is forbidden for broker socket access.');
  }
  return gid;
}

export function parseSocketGroupGidStrict(raw: string | undefined): number {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new Error('SOCKET_GID_REQUIRED: TPB_BROKER_SOCKET_GID must be set and non-empty in strict Linux mode.');
  }
  const trimmed = raw.trim();
  if (!/^[0-9]+$/.test(trimmed)) {
    throw new Error('SOCKET_GID_INVALID: TPB_BROKER_SOCKET_GID must be a positive integer.');
  }
  return validateSocketGroupGidNumber(Number(trimmed));
}

export interface RuntimeBrokerOptions {
  stateDir: string;
  socketPath: string;
  runtime: OciRuntime;
  controlPlanePublicKeyPem: string;
  /** Distinct OS UIDs permitted to connect on Linux multi-UID deployments. */
  allowedWorkerUids?: readonly number[];
  /** Explicit expected/target group GID for broker.sock on Linux (e.g., tpb-workers GID). */
  socketGroupGid?: number;
  /**
   * Must be explicitly true on Windows or single-UID local WSL2 development.
   * Cooperative serialization only; does NOT provide an OS-enforced boundary.
   */
  allowSameUidCooperativeMode?: boolean;
  peerCredReader?: PeerCredReader;
  /** @internal Optional override for testing lock identity loss recovery fencing. */
  lockAcquirer?: (lockPath: string) => OciHeldLock;
  sweeperIntervalMs?: number;
  leaseTtlMs?: number;
  shutdownWaitMs?: number;
  onEpochSuperseded?: () => void;
}

export interface BrokerSweepReport {
  expiredLeasesReaped: string[];
  cleanupRetried: string[];
  lateContainersReaped: string[];
  rogueContainersReaped: string[];
  workspacesCleaned: string[];
  sweepErrors: Array<{ runId: string; message: string }>;
}

function sha256Hex(bytes: Buffer): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function errorResponse(code: string, message: string): BrokerErrorResponse {
  return {
    ok: false,
    code,
    message,
    qualifiedIsolation: false,
    hostProcessFallback: false,
  };
}

function readHostBootId(): string | null {
  if (process.platform !== 'linux') return null;
  try {
    return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  } catch {
    return null;
  }
}

export class RuntimeBrokerServer {
  readonly stateDir: string;
  readonly socketPath: string;
  readonly cooperativeSameUidMode: boolean;

  private readonly peerCredReader: PeerCredReader;
  private readonly lockAcquirer: (lockPath: string) => OciHeldLock;
  private readonly allowedWorkerUidSet: ReadonlySet<number> | null;
  private readonly leaseTtlMs: number;
  private readonly shutdownWaitMs: number;
  private readonly sweeperIntervalMs: number;

  private heldLock: OciHeldLock | null = null;
  private store: RuntimeBrokerStore | null = null;
  private server: net.Server | null = null;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private activeSweep: Promise<BrokerSweepReport> | null = null;
  private inFlightRpcs = 0;
  private shuttingDown = false;
  private started = false;
  private activeSockets = new Set<net.Socket>();
  private activeWaitControllers = new Map<string, AbortController>();
  private shutdownPromise: Promise<{ inFlightCount: number; clean: boolean }> | null = null;

  constructor(private readonly options: RuntimeBrokerOptions) {
    this.stateDir = assertOciStateDir(options.stateDir);
    assertOciStateFilesystem(this.stateDir);
    this.socketPath = options.socketPath;
    this.cooperativeSameUidMode = options.allowSameUidCooperativeMode === true;
    this.peerCredReader = options.peerCredReader ?? readLinuxSocketPeerCred;
    this.lockAcquirer = options.lockAcquirer ?? ((lockPath: string) => acquireOciRecordLock(lockPath, 0));
    this.leaseTtlMs = options.leaseTtlMs ?? BROKER_DEFAULT_LEASE_TTL_MS;
    this.shutdownWaitMs = options.shutdownWaitMs ?? 15_000;
    this.sweeperIntervalMs = options.sweeperIntervalMs ?? 5_000;

    if (process.platform !== 'linux' && !this.cooperativeSameUidMode) {
      throw new Error('Strict multi-UID broker isolation requires Linux. Non-Linux hosts must explicitly opt into allowSameUidCooperativeMode.');
    }

    const brokerUid = typeof process.getuid === 'function' ? process.getuid() : undefined;
    if (options.allowedWorkerUids !== undefined) {
      const validated = validateAllowedWorkerUidsList(
        options.allowedWorkerUids,
        brokerUid,
        this.cooperativeSameUidMode,
      );
      this.allowedWorkerUidSet = new Set(validated);
    } else if (process.platform === 'linux' && !this.cooperativeSameUidMode) {
      throw new Error('ALLOWED_WORKER_UIDS_REQUIRED: Strict Linux multi-UID mode requires non-empty allowedWorkerUids.');
    } else {
      this.allowedWorkerUidSet = null;
    }

    if (options.socketGroupGid !== undefined) {
      validateSocketGroupGidNumber(options.socketGroupGid);
    } else if (process.platform === 'linux' && !this.cooperativeSameUidMode) {
      throw new Error(
        'SOCKET_GID_REQUIRED: Strict Linux multi-UID mode requires non-zero socketGroupGid (tpb-workers GID).',
      );
    }
  }

  get currentEpoch(): number {
    return this.store?.currentEpoch ?? 0;
  }

  getStore(): RuntimeBrokerStore {
    if (!this.store) throw new Error('Broker store is not initialized.');
    return this.store;
  }

  async start(): Promise<{ epoch: number; socketPath: string }> {
    if (this.started) {
      throw new Error('RuntimeBrokerServer is already started.');
    }

    // 1. Prepare / validate restrictive directories BEFORE acquiring lock or creating DB.
    fs.mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(this.stateDir, 'workspaces'), { recursive: true, mode: 0o700 });
    if (process.platform === 'linux') {
      fs.chmodSync(this.stateDir, 0o700);
      fs.chmodSync(path.join(this.stateDir, 'workspaces'), 0o700);
      const st = fs.lstatSync(this.stateDir);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error('Broker state directory must be a real directory, not a symlink.');
      }
      const myUid = process.getuid?.();
      if (myUid !== undefined && st.uid !== myUid) {
        throw new Error('Broker state directory owner does not match broker UID.');
      }
      if ((st.mode & 0o077) !== 0) {
        throw new Error('Broker state directory must not be group or world accessible (requires 0700).');
      }
    }

    if (!this.socketPath.startsWith('\\\\.\\pipe\\')) {
      const socketDir = path.dirname(this.socketPath);
      if (process.platform === 'linux' && !this.cooperativeSameUidMode) {
        // Strict Linux multi-UID mode requires systemd-precreated socketDir (never mkdirSync fallback).
        let dirStat: fs.Stats;
        try {
          dirStat = fs.lstatSync(socketDir);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
            throw new Error(
              'BROKER_SOCKET_DIR_MISSING: Strict Linux mode requires pre-created broker socket directory (mode 2710).',
            );
          }
          throw err;
        }
        if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
          throw new Error(
            'BROKER_SOCKET_DIR_SYMLINK_OR_NOT_DIR: Broker socket directory must be a real directory, not a symlink.',
          );
        }
        const myUid = process.getuid?.();
        if (myUid !== undefined && dirStat.uid !== myUid) {
          throw new Error('Broker socket directory owner does not match broker UID.');
        }
        const expectedGid = validateSocketGroupGidNumber(this.options.socketGroupGid);
        if (dirStat.gid !== expectedGid) {
          throw new Error('Broker socket directory group GID does not match configured socketGroupGid.');
        }
        if ((dirStat.mode & 0o067) !== 0) {
          throw new Error(
            'Broker socket directory must deny group read/write and all world access (requires 2710 traversal-only).',
          );
        }
        if ((dirStat.mode & 0o010) === 0) {
          throw new Error(
            'Broker socket directory must grant group execute/traversal permission (requires 2710 traversal-only).',
          );
        }
        if ((dirStat.mode & 0o2000) === 0) {
          throw new Error('Broker socket directory must enable setgid bit (requires mode 2710).');
        }
        if ((dirStat.mode & 0o700) !== 0o700) {
          throw new Error('Broker socket directory must grant owner rwx permissions (requires mode 2710).');
        }
        if ((dirStat.mode & 0o7777) !== 0o2710) {
          throw new Error(
            'Broker socket directory must have exact mode 2710 without unexpected setuid or sticky bits.',
          );
        }
      } else {
        fs.mkdirSync(socketDir, { recursive: true, mode: 0o710 });
        if (process.platform === 'linux') {
          let dirStat = fs.lstatSync(socketDir);
          if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
            throw new Error(
              'BROKER_SOCKET_DIR_SYMLINK_OR_NOT_DIR: Broker socket directory must be a real directory, not a symlink.',
            );
          }
          if (this.options.socketGroupGid !== undefined) {
            const expectedGid = validateSocketGroupGidNumber(this.options.socketGroupGid);
            if (dirStat.gid !== expectedGid) {
              fs.chownSync(socketDir, process.getuid!(), expectedGid);
            }
            // Apply chmod after chown (which clears setgid) and re-check with lstatSync regardless of UMask=0077.
            fs.chmodSync(socketDir, 0o2710);
            dirStat = fs.lstatSync(socketDir);
            if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
              throw new Error(
                'BROKER_SOCKET_DIR_SYMLINK_OR_NOT_DIR: Broker socket directory must be a real directory, not a symlink.',
              );
            }
            if (dirStat.gid !== expectedGid || (dirStat.mode & 0o7777) !== 0o2710) {
              throw new Error('Broker socket directory failed post-chmod 2710 / GID verification.');
            }
          }
          if ((dirStat.mode & 0o067) !== 0) {
            throw new Error(
              'Broker socket directory must deny group read/write and all world access (requires 0710/2710 traversal-only or 0700).',
            );
          }
        }
      }
    }

    // 2. Acquire never-deleted singleton OS flock BEFORE touching SQLite or socket.
    const lockPath = path.join(this.stateDir, 'broker.lock');
    const lock = this.lockAcquirer(lockPath);
    if (!lock.matches()) {
      lock.release();
      throw new Error('Broker lock identity mismatch.');
    }
    this.heldLock = lock;

    // 3. Open SQLite WAL store and atomically bump epoch + reconcile in-flight state.
    const dbPath = path.join(this.stateDir, 'broker.sqlite');
    let store: RuntimeBrokerStore | null = null;
    try {
      store = new RuntimeBrokerStore(dbPath);
      if (process.platform === 'linux') {
        fs.chmodSync(dbPath, 0o600);
      }
      const boot = store.startupBumpEpochAndReconcile(Date.now(), readHostBootId());
      this.store = store;

      // 4. Safely replace stale socket file ONLY after holding lock & bumping epoch.
      if (!this.socketPath.startsWith('\\\\.\\pipe\\')) {
        let existingStat: fs.Stats | null = null;
        try {
          existingStat = fs.lstatSync(this.socketPath);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw err;
          }
        }
        if (existingStat !== null) {
          if (existingStat.isSymbolicLink()) {
            throw new Error('BROKER_SOCKET_SYMLINK_FORBIDDEN: Broker socket path must not be a symbolic link.');
          }
          if (existingStat.isDirectory()) {
            throw new Error('BROKER_SOCKET_PATH_UNEXPECTED: Broker socket path is a directory.');
          }
          if (!existingStat.isSocket()) {
            throw new Error(
              'BROKER_SOCKET_PATH_UNEXPECTED: Refusing to remove non-socket filesystem object at broker socket path.',
            );
          }
          fs.unlinkSync(this.socketPath);
        }
      }

      await this.listenSocket();
      this.started = true;

      if (this.sweeperIntervalMs > 0) {
        this.sweepTimer = setInterval(() => {
          if (!this.shuttingDown) {
            void this.sweepOnce().catch(() => undefined);
          }
        }, this.sweeperIntervalMs);
        this.sweepTimer.unref?.();
      }
      return { epoch: boot.epoch, socketPath: this.socketPath };
    } catch (error) {
      try {
        store?.close();
      } catch {
        // ignore
      }
      this.store = null;
      try {
        this.heldLock?.release();
      } catch {
        // ignore
      }
      this.heldLock = null;
      throw error;
    }
  }

  private listenSocket(): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = net.createServer((socket) => {
        this.handleConnection(socket);
      });
      this.server = server;
      server.once('error', reject);
      server.listen(this.socketPath, () => {
        server.removeListener('error', reject);
        if (process.platform === 'linux' && !this.socketPath.startsWith('\\\\.\\pipe\\')) {
          try {
            const myUid = process.getuid?.();
            const expectedGid = !this.cooperativeSameUidMode
              ? validateSocketGroupGidNumber(this.options.socketGroupGid)
              : this.options.socketGroupGid;
            if (expectedGid !== undefined && myUid !== undefined) {
              fs.chownSync(this.socketPath, myUid, expectedGid);
            }
            // Explicitly set restrictive socket permissions (0660) regardless of process umask (e.g. UMask=0077).
            fs.chmodSync(this.socketPath, 0o660);
            const sockStat = fs.lstatSync(this.socketPath);
            if (sockStat.isSymbolicLink() || !sockStat.isSocket()) {
              throw new Error('Broker socket path is not a Unix domain socket.');
            }
            if ((sockStat.mode & 0o777) !== 0o660) {
              throw new Error('Broker socket permissions failed post-chmod 0660 verification.');
            }
            if (myUid !== undefined && sockStat.uid !== myUid) {
              throw new Error('Broker socket owner UID does not match broker UID.');
            }
            if (expectedGid !== undefined && sockStat.gid !== expectedGid) {
              throw new Error('Broker socket group GID does not match configured socketGroupGid.');
            }
          } catch (err) {
            server.close(() => reject(err));
            return;
          }
        }
        resolve();
      });
    });
  }

  private assertLockMatches(): void {
    if (!this.heldLock || !this.heldLock.matches()) {
      throw new BrokerLockIdentityLostError();
    }
  }

  private authorizePeerUid(uid: number): { ok: true; peerUid: number } | { ok: false; code: string; message: string } {
    if (process.platform === 'linux') {
      const brokerUid = process.getuid?.();
      if (!this.cooperativeSameUidMode && brokerUid !== undefined && uid === brokerUid) {
        return { ok: false, code: 'SAME_UID_FORBIDDEN', message: 'Broker UID cannot act as a worker in strict multi-UID mode.' };
      }
      if (!this.cooperativeSameUidMode && this.allowedWorkerUidSet === null) {
        return { ok: false, code: 'UNAUTHORIZED_UID', message: 'Strict multi-UID mode requires non-empty allowedWorkerUids.' };
      }
      if (this.allowedWorkerUidSet && !this.allowedWorkerUidSet.has(uid)) {
        return { ok: false, code: 'UNAUTHORIZED_UID', message: 'Peer UID is not in allowedWorkerUids.' };
      }
      return { ok: true, peerUid: uid };
    }
    if (!this.cooperativeSameUidMode) {
      return { ok: false, code: 'PEERCRED_UNAVAILABLE', message: 'SO_PEERCRED is required outside cooperative mode.' };
    }
    return { ok: true, peerUid: uid };
  }

  private authorizeConnection(socket: net.Socket): { ok: true; peerUid: number } | { ok: false; code: string; message: string } {
    if (process.platform === 'linux') {
      const cred: PeerCredentials | null = this.peerCredReader(socket);
      if (!cred) {
        return { ok: false, code: 'PEERCRED_UNAVAILABLE', message: 'Kernel SO_PEERCRED unavailable; refusing connection.' };
      }
      return this.authorizePeerUid(cred.uid);
    }
    if (!this.cooperativeSameUidMode) {
      return { ok: false, code: 'PEERCRED_UNAVAILABLE', message: 'SO_PEERCRED is required outside cooperative mode.' };
    }
    return { ok: true, peerUid: 0 };
  }

  private handleConnection(socket: net.Socket): void {
    if (this.shuttingDown) {
      socket.destroy();
      return;
    }
    const auth = this.authorizeConnection(socket);
    if (!auth.ok) {
      try {
        // A refused peer must not hold a descriptor. Drain its side so EOF is observed,
        // then close once the error line is flushed, with a bounded fallback.
        socket.on('error', () => socket.destroy());
        socket.resume();
        socket.end(`${JSON.stringify(errorResponse(auth.code, auth.message))}\n`, () => socket.destroy());
        socket.setTimeout(1_000, () => socket.destroy());
      } catch {
        socket.destroy();
      }
      return;
    }
    this.activeSockets.add(socket);
    socket.on('close', () => {
      this.activeSockets.delete(socket);
    });

    let buffer = Buffer.alloc(0);
    let processing: Promise<void> = Promise.resolve();
    socket.on('data', (chunk: Buffer) => {
      if (buffer.length + chunk.length > BROKER_MAX_RPC_FRAME_BYTES) {
        socket.end(`${JSON.stringify(errorResponse('FRAME_TOO_LARGE', 'RPC frame exceeds limit.'))}\n`);
        socket.destroy();
        return;
      }
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        const nl = buffer.indexOf(0x0a);
        if (nl < 0) break;
        const line = buffer.subarray(0, nl).toString('utf8').trim();
        buffer = buffer.subarray(nl + 1);
        if (!line) continue;
        processing = processing.then(async () => {
          const response = await this.dispatchRawJson(line, auth.peerUid);
          if (!socket.destroyed) {
            socket.write(`${JSON.stringify(response)}\n`);
          }
        });
      }
    });
    socket.on('error', () => {
      // Ignore client socket disconnects; in-flight ops still reconcile in WAL.
    });
  }

  private async dispatchRawJson(line: string, peerUid: number): Promise<BrokerRpcResponse> {
    if (this.shuttingDown) {
      return errorResponse('BROKER_STOPPED', 'Runtime broker is shutting down.');
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(line);
    } catch {
      return errorResponse('REQUEST_MALFORMED', 'RPC payload must be valid JSON.');
    }
    const parsed = parseBrokerRpcRequest(parsedJson);
    if (!parsed.ok) {
      return errorResponse(parsed.code, parsed.message);
    }
    this.inFlightRpcs += 1;
    try {
      return await this.handleRpc(parsed.request, peerUid);
    } catch (error) {
      if (error instanceof BrokerEpochSupersededError || error instanceof BrokerLockIdentityLostError) {
        setImmediate(() => {
          void this.emergencyHalt();
        });
        return errorResponse(error.code, error.message);
      }
      if (error instanceof BrokerStoreRejectionError) {
        return errorResponse(error.code, error.message);
      }
      return errorResponse('BROKER_ERROR', error instanceof Error ? error.message : 'Broker RPC failed.');
    } finally {
      this.inFlightRpcs -= 1;
    }
  }

  private async handleRpc(req: BrokerRpcRequest, peerUid: number): Promise<BrokerRpcResponse> {
    const peerAuth = this.authorizePeerUid(peerUid);
    if (!peerAuth.ok) {
      return errorResponse(peerAuth.code, peerAuth.message);
    }
    this.assertLockMatches();
    const store = this.getStore();

    if (req.method === 'probe') {
      const probe = await this.options.runtime.probe(req.expectedImageDigest);
      return {
        ok: true,
        method: 'probe',
        probe,
        qualifiedIsolation: false,
        hostProcessFallback: false,
      };
    }

    if (req.method === 'acquire_run') {
      const nowMs = Date.now();
      const cap = verifyAdmissionCapability(
        req.capabilityToken,
        this.options.controlPlanePublicKeyPem,
        nowMs,
      );
      if (!cap.ok) {
        return errorResponse(cap.code, cap.message);
      }
      if (Math.abs(nowMs - req.ts) > 60_000) {
        return errorResponse('REQUEST_EXPIRED', 'acquire_run timestamp is outside allowed skew.');
      }
      const payload = canonicalAcquireSigningPayload(req.capabilityToken, req.ts);
      if (!verifyWorkerRpcSignature(payload, req.workerSignature, cap.claims.workerPubKey)) {
        return errorResponse('INVALID_SIGNATURE', 'Worker PoP signature failed.');
      }
      const record = store.acquireRun(cap.claims, peerUid, this.leaseTtlMs, nowMs);
      return {
        ok: true,
        method: 'acquire_run',
        runId: record.runId,
        brokerEpoch: record.brokerEpoch,
        brokerGen: record.brokerGen,
        leaseExpiresAt: record.leaseExpiresAt,
        qualifiedIsolation: false,
        hostProcessFallback: false,
      };
    }

    const existing = store.getRun(req.runId);
    if (!existing) {
      return errorResponse('RUN_NOT_FOUND', 'Run record does not exist.');
    }
    const sigPayload = canonicalFencedRpcSigningPayload(req);
    if (!verifyWorkerRpcSignature(sigPayload, req.workerSignature, existing.workerPubKey)) {
      return errorResponse('INVALID_SIGNATURE', 'Worker PoP signature failed.');
    }

    if (req.method === 'renew_lease') {
      const renewed = store.renewLease({
        runId: req.runId,
        brokerEpoch: req.brokerEpoch,
        brokerGen: req.brokerGen,
        peerUid,
        seq: req.seq,
        opId: req.opId,
        leaseTtlMs: this.leaseTtlMs,
      });
      if (renewed.kind === 'cached') {
        return JSON.parse(renewed.cachedResultJson) as BrokerRpcResponse;
      }
      return {
        ok: true,
        method: 'renew_lease',
        leaseExpiresAt: renewed.leaseExpiresAt,
        qualifiedIsolation: false,
        hostProcessFallback: false,
      };
    }

    if (req.method === 'recover_status') {
      const rec = store.authorizeRecoverStatusRead({
        runId: req.runId,
        brokerEpoch: req.brokerEpoch,
        brokerGen: req.brokerGen,
        peerUid,
        seq: req.seq,
      });
      return {
        ok: true,
        method: 'recover_status',
        state: rec.state,
        terminalOutcome: rec.terminalOutcome,
        guestId: rec.guestId,
        daemonCreateUnproven: rec.daemonCreateUnproven,
        qualifiedIsolation: false,
        hostProcessFallback: false,
      };
    }

    if (req.method === 'create') {
      const parsedInputs = validateBrokerStagedInputs(req.inputs);
      if (!parsedInputs.ok) {
        return errorResponse(parsedInputs.code, parsedInputs.message);
      }
      for (const input of parsedInputs.inputs) {
        if (sha256Hex(input.bytes) !== input.sha256) {
          return errorResponse('INPUT_HASH_MISMATCH', 'Staged input hash does not match payload.');
        }
      }

      const dispatched = store.dispatchWorkerDockerOp({
        runId: req.runId,
        brokerEpoch: req.brokerEpoch,
        brokerGen: req.brokerGen,
        peerUid,
        seq: req.seq,
        opId: req.opId,
        targetState: 'create_dispatched',
        opName: 'docker_create',
      });
      if (dispatched.kind === 'cached') {
        return JSON.parse(dispatched.cachedResultJson) as BrokerRpcResponse;
      }

      const { record, guestId } = dispatched;
      const workspace = path.join(this.stateDir, 'workspaces', record.runId);
      fs.mkdirSync(workspace, { recursive: true });
      const createSpec: OciCreateSpec = {
        runId: record.runId,
        imageDigest: record.expectedImageDigest,
        command: record.command,
        env: guestEnvironment(),
        limits: record.limits,
        inputs: parsedInputs.inputs.map((item) => ({ relativePath: item.relativePath, bytes: item.bytes })),
        network: 'none',
        readOnlyRoot: true,
        user: OCI_GUEST_USER,
        capDrop: 'ALL',
        seccomp: 'default',
        hostMounts: [],
        guestName: guestId,
        clearEntrypoint: true,
        labels: {
          [BROKER_LABEL_RUN_ID]: record.runId,
          [BROKER_LABEL_GEN]: String(record.brokerGen),
          [BROKER_LABEL_EPOCH]: String(record.brokerEpoch),
        },
      };

      try {
        const created = await this.options.runtime.create(createSpec, {
          assertStillOwner: () => this.assertLockMatches(),
        });
        const response: BrokerRpcResponse = {
          ok: true,
          method: 'create',
          guestId: created.guestId,
          qualifiedIsolation: false,
          hostProcessFallback: false,
        };
        this.assertLockMatches();
        store.completeDockerOp({
          runId: record.runId,
          opId: req.opId,
          nextState: 'running',
          cachedOpSeq: req.seq,
          cachedResultJson: JSON.stringify(response),
          detail: 'create_succeeded',
        });
        return response;
      } catch (err) {
        if (err instanceof BrokerLockIdentityLostError || err instanceof BrokerEpochSupersededError) {
          throw err;
        }
        const lookup = await this.safeLookupGuest(guestId);
        this.assertLockMatches();
        const isPostCreateCleanedFailure =
          err instanceof OciGuestError &&
          err.guestId !== null &&
          (err.failureCode === 'STAGING_FAILED' || err.failureCode === 'WORKSPACE_UNAVAILABLE') &&
          lookup === 'absent';
        if (isPostCreateCleanedFailure) {
          store.completeDockerOp({
            runId: record.runId,
            opId: req.opId,
            nextState: 'stop_dispatched',
            pendingOutcome: 'failed',
            detail: `post_create_${err.failureCode.toLowerCase()}`,
          });
          const stopOpId = `${req.opId}-postclean`;
          const reDispatch = store.dispatchRecoveryStop({
            runId: record.runId,
            opId: stopOpId,
            reason: `post_create_${err.failureCode.toLowerCase()}`,
            bumpGeneration: false,
          });
          await this.executeStopAndCommit(reDispatch.record, stopOpId, 'failed', req.seq, err.message);
          return errorResponse(err.failureCode, err.message);
        }
        if (lookup === 'present' || (err instanceof OciGuestError && err.failureCode === 'CLEANUP_FAILED')) {
          store.completeDockerOp({
            runId: record.runId,
            opId: req.opId,
            nextState: 'stop_dispatched',
            pendingOutcome: 'failed',
            detail: 'create_failed_guest_present',
          });
          const stopOpId = `${req.opId}-cleanup`;
          const reDispatch = store.dispatchRecoveryStop({
            runId: record.runId,
            opId: stopOpId,
            reason: 'create_failed_cleanup',
            bumpGeneration: false,
          });
          const stopRes = await this.executeStopAndCommit(
            reDispatch.record,
            stopOpId,
            'failed',
            req.seq,
            err instanceof Error ? err.message : 'OCI guest creation failed.',
          );
          if (!stopRes.ok) return stopRes;
          return errorResponse(
            err instanceof OciGuestError ? err.failureCode : 'CREATE_FAILED',
            err instanceof Error ? err.message : 'OCI guest creation failed.',
          );
        }
        // Absent or unknown after create_dispatched MUST quarantine; never assume non-creation.
        this.assertLockMatches();
        store.completeDockerOp({
          runId: record.runId,
          opId: req.opId,
          nextState: 'quarantined_create',
          detail: `create_unsettled_${lookup}`,
        });
        return errorResponse('CREATE_UNSETTLED', 'OCI create was dispatched and its outcome is unsettled; run quarantined.');
      }
    }

    if (req.method === 'wait') {
      const checked = store.authorizeWaitRead({
        runId: req.runId,
        brokerEpoch: req.brokerEpoch,
        brokerGen: req.brokerGen,
        peerUid,
        seq: req.seq,
      });
      if (checked.cachedResultJson !== null) {
        return JSON.parse(checked.cachedResultJson) as BrokerRpcResponse;
      }
      const { record } = checked;
      const guestId = record.guestId;
      if (!guestId) {
        return errorResponse('INVALID_STATE', 'Run has no guestId.');
      }
      const waitController = new AbortController();
      this.activeWaitControllers.set(record.runId, waitController);
      const leaseMsRemaining = Math.max(100, record.leaseExpiresAt - Date.now());
      const leaseTimer = setTimeout(() => waitController.abort(), leaseMsRemaining);
      leaseTimer.unref?.();
      try {
        const boundedTimeout = Math.min(req.timeoutMs, record.limits.timeoutMs);
        const waited = await this.options.runtime.wait(guestId, boundedTimeout, waitController.signal);
        const response: BrokerRpcResponse = {
          ok: true,
          method: 'wait',
          exitCode: waited.exitCode,
          timedOut: waited.timedOut,
          cancelled: waited.cancelled,
          reaped: waited.reaped,
          outputsReady: waited.outputsReady,
          qualifiedIsolation: false,
          hostProcessFallback: false,
        };
        store.recordCachedWorkerResult({
          runId: record.runId,
          seq: req.seq,
          resultJson: JSON.stringify(response),
        });
        return response;
      } finally {
        clearTimeout(leaseTimer);
        this.activeWaitControllers.delete(record.runId);
      }
    }

    if (req.method === 'collect') {
      const dispatched = store.dispatchWorkerDockerOp({
        runId: req.runId,
        brokerEpoch: req.brokerEpoch,
        brokerGen: req.brokerGen,
        peerUid,
        seq: req.seq,
        opId: req.opId,
        targetState: 'collect_dispatched',
        opName: 'docker_collect',
      });
      if (dispatched.kind === 'cached') {
        return JSON.parse(dispatched.cachedResultJson) as BrokerRpcResponse;
      }
      const { record, guestId } = dispatched;
      try {
        const collected = await this.options.runtime.collect(guestId, req.outputPaths, () => this.assertLockMatches());
        const files: BrokerCollectedOutputDto[] = collected.files.map((file) => ({
          relativePath: file.relativePath,
          kind: file.kind,
          base64: file.bytes ? file.bytes.toString('base64') : undefined,
          symlinkTarget: file.symlinkTarget,
          guestSha256: file.guestSha256,
        }));
        const response: BrokerRpcResponse = {
          ok: true,
          method: 'collect',
          files,
          exitCode: collected.exitCode,
          qualifiedIsolation: false,
          hostProcessFallback: false,
        };
        this.assertLockMatches();
        store.completeDockerOp({
          runId: record.runId,
          opId: req.opId,
          nextState: 'stop_dispatched',
          exitCode: collected.exitCode,
          cachedOpSeq: req.seq,
          cachedResultJson: JSON.stringify(response),
          detail: 'collect_succeeded',
        });
        return response;
      } catch (err) {
        if (err instanceof BrokerLockIdentityLostError || err instanceof BrokerEpochSupersededError) {
          throw err;
        }
        this.assertLockMatches();
        store.completeDockerOp({
          runId: record.runId,
          opId: req.opId,
          nextState: 'cleanup_failed',
          detail: err instanceof Error ? err.message : 'collect_failed',
        });
        return errorResponse('CLEANUP_FAILED', err instanceof Error ? err.message : 'Output collection failed.');
      }
    }

    // stop_and_cleanup
    if (
      existing.ownerUid === peerUid &&
      existing.brokerEpoch === req.brokerEpoch &&
      existing.brokerGen === req.brokerGen &&
      existing.lastOpSeq === req.seq &&
      existing.lastOpResultJson !== null
    ) {
      return JSON.parse(existing.lastOpResultJson) as BrokerRpcResponse;
    }

    if (existing.state === 'admitted' && existing.inFlightOpId === null && existing.lastOpSeq !== req.seq) {
      const stoppedPreCreate = store.stopAdmittedPreCreate({
        runId: req.runId,
        brokerEpoch: req.brokerEpoch,
        brokerGen: req.brokerGen,
        peerUid,
        seq: req.seq,
        opId: req.opId,
        pendingOutcome: req.pendingOutcome,
        detail: `pre_create_${req.reason}`,
      });
      if (stoppedPreCreate.kind === 'cached') {
        return JSON.parse(stoppedPreCreate.cachedResultJson) as BrokerRpcResponse;
      }
      this.assertLockMatches();
      const wsClean = this.deleteWorkspaceSafe(req.runId);
      if (wsClean) {
        this.assertLockMatches();
        store.markWorkspaceCleaned(req.runId);
      }
      const outcomeState = stoppedPreCreate.record.terminalOutcome ?? (req.pendingOutcome === 'failed' ? 'failed' : 'interrupted');
      const res: BrokerRpcResponse = {
        ok: true,
        method: 'stop_and_cleanup',
        terminalOutcome: outcomeState,
        state: wsClean ? 'workspace_cleaned' : outcomeState,
        terminationAccepted: false,
        workspaceMarkedClean: wsClean,
        qualifiedIsolation: false,
        hostProcessFallback: false,
      };
      this.assertLockMatches();
      store.recordCachedWorkerResult({ runId: req.runId, seq: req.seq, resultJson: JSON.stringify(res) });
      return res;
    }

    const dispatched = store.dispatchWorkerDockerOp({
      runId: req.runId,
      brokerEpoch: req.brokerEpoch,
      brokerGen: req.brokerGen,
      peerUid,
      seq: req.seq,
      opId: req.opId,
      targetState: 'stop_dispatched',
      opName: `docker_stop_${req.reason}`,
      pendingOutcome: req.pendingOutcome,
      exitCode: req.exitCode,
      collectedOutputsJson: req.outputs ? JSON.stringify(req.outputs) : null,
    });
    if (dispatched.kind === 'cached') {
      return JSON.parse(dispatched.cachedResultJson) as BrokerRpcResponse;
    }
    this.activeWaitControllers.get(req.runId)?.abort();
    return this.executeStopAndCommit(
      dispatched.record,
      req.opId,
      req.pendingOutcome,
      req.seq,
    );
  }

  private async executeStopAndCommit(
    record: BrokerRunRecord,
    opId: string,
    outcome: 'completed' | 'failed' | 'cancelled',
    cachedSeq?: number,
    failureMessage?: string,
  ): Promise<BrokerRpcResponse> {
    const store = this.getStore();
    const guestId = record.guestId ?? `tpb-${record.runId}-g${record.brokerGen}`;
    try {
      this.assertLockMatches();
      await this.options.runtime.kill(guestId);
      this.assertLockMatches();
      await this.options.runtime.remove(guestId);
      this.assertLockMatches();
      const lookup = await this.safeLookupGuest(guestId);
      if (lookup !== 'absent') {
        this.assertLockMatches();
        store.completeDockerOp({
          runId: record.runId,
          opId,
          nextState: 'cleanup_failed',
          detail: `guest_lookup_${lookup}`,
        });
        return errorResponse('CLEANUP_FAILED', failureMessage ?? 'Guest was not confirmed absent after stop and remove.');
      }

      this.assertLockMatches();
      store.completeDockerOp({
        runId: record.runId,
        opId,
        nextState: outcome,
        terminalOutcome: outcome,
        detail: failureMessage ?? `stop_confirmed_${outcome}`,
      });
      this.assertLockMatches();
      const workspaceMarkedClean = this.deleteWorkspaceSafe(record.runId);
      if (workspaceMarkedClean) {
        this.assertLockMatches();
      }
      const finalRecord = workspaceMarkedClean ? store.markWorkspaceCleaned(record.runId) : store.getRun(record.runId)!;
      const response: BrokerRpcResponse = {
        ok: true,
        method: 'stop_and_cleanup',
        terminalOutcome: finalRecord.terminalOutcome ?? outcome,
        state: finalRecord.state,
        terminationAccepted: true,
        workspaceMarkedClean,
        qualifiedIsolation: false,
        hostProcessFallback: false,
      };
      if (cachedSeq !== undefined) {
        this.assertLockMatches();
        store.recordCachedWorkerResult({
          runId: record.runId,
          seq: cachedSeq,
          resultJson: JSON.stringify(response),
        });
      }
      return response;
    } catch (err) {
      if (err instanceof BrokerLockIdentityLostError || err instanceof BrokerEpochSupersededError) {
        throw err;
      }
      const msg = err && typeof err === 'object' && 'message' in err ? String((err as { message: unknown }).message) : String(err);
      this.assertLockMatches();
      store.completeDockerOp({
        runId: record.runId,
        opId,
        nextState: 'cleanup_failed',
        detail: msg,
      });
      return errorResponse('CLEANUP_FAILED', failureMessage ?? msg);
    }
  }

  private async safeLookupGuest(guestId: string): Promise<'absent' | 'present' | 'unknown'> {
    try {
      return await this.options.runtime.lookupGuest(guestId);
    } catch {
      return 'unknown';
    }
  }

  private deleteWorkspaceSafe(runId: string): boolean {
    const workspace = path.join(this.stateDir, 'workspaces', runId);
    try {
      fs.rmSync(workspace, { recursive: true, force: true });
      return !fs.existsSync(workspace);
    } catch {
      return false;
    }
  }

  async sweepOnce(nowMs = Date.now()): Promise<BrokerSweepReport> {
    if (this.activeSweep) return this.activeSweep;
    this.activeSweep = this.runSweepInternal(nowMs).finally(() => {
      this.activeSweep = null;
    });
    return this.activeSweep;
  }

  private async runSweepInternal(nowMs: number): Promise<BrokerSweepReport> {
    const report: BrokerSweepReport = {
      expiredLeasesReaped: [],
      cleanupRetried: [],
      lateContainersReaped: [],
      rogueContainersReaped: [],
      workspacesCleaned: [],
      sweepErrors: [],
    };
    const store = this.getStore();
    this.assertLockMatches();

    // 1. Reap expired leases (admitted, running, or post-collect abandoned stop_dispatched).
    for (const expired of store.listExpiredLeases(nowMs)) {
      if (this.shuttingDown) break;
      try {
        this.assertLockMatches();
        if (expired.state === 'admitted') {
          this.interruptAdmittedRun(expired.runId, nowMs);
          this.assertLockMatches();
          if (this.deleteWorkspaceSafe(expired.runId)) {
            this.assertLockMatches();
            store.markWorkspaceCleaned(expired.runId, nowMs);
            report.workspacesCleaned.push(expired.runId);
          }
          report.expiredLeasesReaped.push(expired.runId);
          continue;
        }
        if (expired.state === 'running' || expired.state === 'stop_dispatched') {
          const opId = `sweep-exp-${expired.runId}-${nowMs}`;
          const dispatched = store.dispatchRecoveryStop({
            runId: expired.runId,
            opId,
            reason: expired.state === 'stop_dispatched' ? 'lease_expired_post_collect' : 'lease_expired_running',
          });
          const reaped = await this.reapGuestToState(dispatched.record, dispatched.guestId, opId, 'interrupted', nowMs);
          if (reaped.absent) {
            report.expiredLeasesReaped.push(expired.runId);
            if (reaped.workspaceCleaned) report.workspacesCleaned.push(expired.runId);
          } else {
            report.sweepErrors.push({ runId: expired.runId, message: 'Expired guest still present after kill/rm.' });
          }
        }
      } catch (err) {
        if (err instanceof BrokerEpochSupersededError || err instanceof BrokerLockIdentityLostError) {
          void this.emergencyHalt();
          throw err;
        }
        report.sweepErrors.push({ runId: expired.runId, message: err instanceof Error ? err.message : 'Expired sweep failed.' });
      }
    }

    // 2. Retry cleanup_failed runs.
    for (const stuck of store.listCleanupFailedRuns()) {
      if (this.shuttingDown) break;
      try {
        this.assertLockMatches();
        const opId = `sweep-cln-${stuck.runId}-${nowMs}`;
        const dispatched = store.dispatchRecoveryStop({
          runId: stuck.runId,
          opId,
          reason: 'retry_cleanup_failed',
        });
        const targetOutcome = stuck.pendingOutcome ?? 'interrupted';
        const reaped = await this.reapGuestToState(dispatched.record, dispatched.guestId, opId, targetOutcome, nowMs);
        if (reaped.absent) {
          report.cleanupRetried.push(stuck.runId);
          if (reaped.workspaceCleaned) report.workspacesCleaned.push(stuck.runId);
        } else {
          report.sweepErrors.push({ runId: stuck.runId, message: 'Cleanup retry failed; guest still not absent.' });
        }
      } catch (err) {
        if (err instanceof BrokerEpochSupersededError || err instanceof BrokerLockIdentityLostError) {
          void this.emergencyHalt();
          throw err;
        }
        report.sweepErrors.push({ runId: stuck.runId, message: err instanceof Error ? err.message : 'Cleanup retry failed.' });
      }
    }

    // 3. Sweep daemon by tpb.run_id label to catch late-materializing quarantined/retired or rogue containers.
    const labeled = this.options.runtime.listGuestsByLabel
      ? await this.options.runtime.listGuestsByLabel(BROKER_LABEL_RUN_ID)
      : null;
    const seenByRunId = new Map<string, { guestId: string; labels: Record<string, string> }[]>();
    if (labeled) {
      for (const item of labeled) {
        const rid = item.labels[BROKER_LABEL_RUN_ID];
        if (!rid) continue;
        const arr = seenByRunId.get(rid) ?? [];
        arr.push({ guestId: item.guestId, labels: item.labels });
        seenByRunId.set(rid, arr);
      }
    }

    for (const qRun of store.listQuarantinedAndRetiredRuns()) {
      if (this.shuttingDown) break;
      try {
        const candidateGuestId = qRun.guestId ?? `tpb-${qRun.runId}-g${qRun.brokerGen}`;
        const matchedFromList = seenByRunId.get(qRun.runId) ?? [];
        let presentGuestId: string | null = matchedFromList[0]?.guestId ?? null;
        if (!presentGuestId) {
          const direct = await this.safeLookupGuest(candidateGuestId);
          if (direct === 'present') presentGuestId = candidateGuestId;
        }
        if (!presentGuestId) {
          // Absence does NOT prove late create cannot finish; stay quarantined_create or retired_unproven.
          this.assertLockMatches();
          store.touchSweepTimestamp(qRun.runId, nowMs);
          continue;
        }
        // Late materialization caught! Transition to stop_dispatched, kill+rm, confirm absent.
        this.assertLockMatches();
        const opId = `sweep-late-${qRun.runId}-${nowMs}`;
        const dispatched = store.dispatchRecoveryStop({
          runId: qRun.runId,
          opId,
          reason: 'late_container_caught',
        });
        const nextOutcome = qRun.terminalOutcome === 'retired_unproven' ? 'retired_unproven' : 'interrupted';
        const reaped = await this.reapGuestToState(dispatched.record, presentGuestId, opId, nextOutcome, nowMs);
        if (reaped.absent) {
          report.lateContainersReaped.push(qRun.runId);
          if (reaped.workspaceCleaned) report.workspacesCleaned.push(qRun.runId);
        } else {
          report.sweepErrors.push({ runId: qRun.runId, message: 'Late container was not confirmed absent.' });
        }
      } catch (err) {
        if (err instanceof BrokerEpochSupersededError || err instanceof BrokerLockIdentityLostError) {
          void this.emergencyHalt();
          throw err;
        }
        report.sweepErrors.push({ runId: qRun.runId, message: err instanceof Error ? err.message : 'Quarantine sweep failed.' });
      }
    }

    // Reap any rogue container from an older epoch or stale generation still present in Docker.
    if (labeled) {
      for (const item of labeled) {
        if (this.shuttingDown) break;
        const rid = item.labels[BROKER_LABEL_RUN_ID];
        const labelEpoch = Number.parseInt(item.labels[BROKER_LABEL_EPOCH] ?? '', 10);
        const labelGen = Number.parseInt(item.labels[BROKER_LABEL_GEN] ?? '', 10);
        const row = rid ? store.getRun(rid) : null;
        const isStaleEpoch = Number.isInteger(labelEpoch) && labelEpoch < store.currentEpoch;
        const isStaleGen = row && Number.isInteger(labelGen) && labelGen < row.brokerGen;
        const isTerminalGuest = row && (row.terminalOutcome !== null || row.state === 'workspace_cleaned');
        if (row && row.inFlightOpId !== null) continue;
        if (isStaleEpoch || isStaleGen || isTerminalGuest) {
          try {
            this.assertLockMatches();
            await this.options.runtime.kill(item.guestId);
            this.assertLockMatches();
            await this.options.runtime.remove(item.guestId);
            if ((await this.safeLookupGuest(item.guestId)) === 'absent') {
              report.rogueContainersReaped.push(item.guestId);
            }
          } catch (err) {
            if (err instanceof BrokerLockIdentityLostError || err instanceof BrokerEpochSupersededError) {
              void this.emergencyHalt();
              throw err;
            }
            // Will retry on next sweep.
          }
        }
      }
    }

    // 4. Retry pending workspace cleanups for terminal non-retired runs.
    for (const pending of store.listPendingWorkspaceCleanups()) {
      if (this.shuttingDown) break;
      try {
        this.assertLockMatches();
        if (this.deleteWorkspaceSafe(pending.runId)) {
          this.assertLockMatches();
          store.markWorkspaceCleaned(pending.runId, nowMs);
          report.workspacesCleaned.push(pending.runId);
        }
      } catch (err) {
        if (err instanceof BrokerLockIdentityLostError || err instanceof BrokerEpochSupersededError) {
          void this.emergencyHalt();
          throw err;
        }
        report.sweepErrors.push({ runId: pending.runId, message: err instanceof Error ? err.message : 'Workspace cleanup failed.' });
      }
    }

    return report;
  }

  private interruptAdmittedRun(runId: string, nowMs: number): void {
    const store = this.getStore();
    const row = store.getRun(runId);
    if (!row || row.state !== 'admitted') return;
    store.interruptAdmittedPreCreate(runId, 'lease_expired_admitted', nowMs);
  }

  private async reapGuestToState(
    record: BrokerRunRecord,
    guestId: string,
    opId: string,
    targetOutcome: 'completed' | 'failed' | 'cancelled' | 'interrupted' | 'retired_unproven',
    nowMs: number,
  ): Promise<{ absent: boolean; workspaceCleaned: boolean }> {
    const store = this.getStore();
    try {
      this.assertLockMatches();
      await this.options.runtime.kill(guestId);
      this.assertLockMatches();
      await this.options.runtime.remove(guestId);
      this.assertLockMatches();
      const lookup = await this.safeLookupGuest(guestId);
      if (lookup !== 'absent') {
        this.assertLockMatches();
        store.completeDockerOp({
          runId: record.runId,
          opId,
          nextState: 'cleanup_failed',
          detail: `reap_lookup_${lookup}`,
          nowMs,
        });
        return { absent: false, workspaceCleaned: false };
      }
      this.assertLockMatches();
      store.completeDockerOp({
        runId: record.runId,
        opId,
        nextState: targetOutcome,
        terminalOutcome: targetOutcome === 'retired_unproven' ? null : targetOutcome,
        detail: targetOutcome === 'retired_unproven' ? 'late_container_reaped_after_retire' : `reap_confirmed_${targetOutcome}`,
        nowMs,
      });
      if (targetOutcome === 'retired_unproven') {
        // Terminal outcome stays retired_unproven; late container was reaped, workspace may now be cleared safely?
        // Per strict quarantine policy, retired_unproven never calls markWorkspaceCleaned unless state transitions via interrupted;
        // retain workspace record cleanly or allow delete only on explicit interrupted.
        return { absent: true, workspaceCleaned: false };
      }
      this.assertLockMatches();
      const cleaned = this.deleteWorkspaceSafe(record.runId);
      if (cleaned) {
        this.assertLockMatches();
        store.markWorkspaceCleaned(record.runId, nowMs);
      }
      return { absent: true, workspaceCleaned: cleaned };
    } catch (err) {
      if (err instanceof BrokerLockIdentityLostError || err instanceof BrokerEpochSupersededError) {
        throw err;
      }
      this.assertLockMatches();
      store.completeDockerOp({
        runId: record.runId,
        opId,
        nextState: 'cleanup_failed',
        detail: err instanceof Error ? err.message : 'reap_exception',
        nowMs,
      });
      return { absent: false, workspaceCleaned: false };
    }
  }

  async retireQuarantined(runId: string): Promise<{ action: 'retired_unproven' | 'interrupted' | 'unchanged'; message: string }> {
    const store = this.getStore();
    this.assertLockMatches();
    const record = store.getRun(runId);
    if (!record || record.state !== 'quarantined_create') {
      return { action: 'unchanged', message: 'Run is not in quarantined_create state.' };
    }
    if (record.inFlightOpId !== null) {
      return { action: 'unchanged', message: 'Run has an operation in flight.' };
    }
    const guestId = record.guestId ?? `tpb-${record.runId}-g${record.brokerGen}`;
    const lookup = await this.safeLookupGuest(guestId);
    this.assertLockMatches();
    if (lookup === 'unknown') {
      return { action: 'unchanged', message: 'Guest lookup returned unknown.' };
    }
    if (lookup === 'present') {
      const opId = `retire-reap-${runId}-${Date.now()}`;
      const dispatched = store.dispatchRecoveryStop({ runId, opId, reason: 'retire_observed_present' });
      const reaped = await this.reapGuestToState(dispatched.record, guestId, opId, 'interrupted', Date.now());
      return reaped.absent
        ? { action: 'interrupted', message: 'Late guest was present, reaped, and marked interrupted.' }
        : { action: 'unchanged', message: 'Late guest could not be confirmed removed.' };
    }
    store.retireQuarantined(runId, true);
    return { action: 'retired_unproven', message: 'Absence observed and retired_unproven recorded; sweeper remains active.' };
  }

  private async emergencyHalt(): Promise<void> {
    this.options.onEpochSuperseded?.();
    await this.shutdown();
  }

  async shutdown(): Promise<{ inFlightCount: number; clean: boolean }> {
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }
    this.shutdownPromise = this.performShutdown();
    return this.shutdownPromise;
  }

  private async performShutdown(): Promise<{ inFlightCount: number; clean: boolean }> {
    this.shuttingDown = true;
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    for (const controller of this.activeWaitControllers.values()) {
      controller.abort();
    }
    if (this.server) {
      const srv = this.server;
      await new Promise<void>((resolve) => {
        const forceTimer = setTimeout(() => {
          for (const sock of this.activeSockets) {
            sock.destroy();
          }
          (srv as net.Server & { closeAllConnections?: () => void }).closeAllConnections?.();
          resolve();
        }, 100);
        srv.close(() => {
          clearTimeout(forceTimer);
          resolve();
        });
        for (const sock of this.activeSockets) {
          sock.end();
        }
      });
      this.server = null;
    }
    const deadline = Date.now() + this.shutdownWaitMs;
    while ((this.inFlightRpcs > 0 || this.activeSweep !== null) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const clean = this.inFlightRpcs === 0 && this.activeSweep === null;
    try {
      this.store?.close();
    } catch {
      // ignore
    }
    this.store = null;
    try {
      this.heldLock?.release();
    } catch {
      // ignore
    }
    this.heldLock = null;
    // Never delete broker.lock; only remove socket file on clean stop.
    if (!this.socketPath.startsWith('\\\\.\\pipe\\')) {
      try {
        fs.rmSync(this.socketPath, { force: true });
      } catch {
        // ignore
      }
    }
    this.started = false;
    return { inFlightCount: this.inFlightRpcs, clean };
  }
}
