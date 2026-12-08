import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { brokerGuestName } from './oci-broker-protocol';
import { RuntimeBrokerStore } from './oci-broker-store';
import { controlPlaneSecretNames, dockerCliEnvironment, isAcceptableOciRunId } from './oci-guest-policy';
import { acquireOciRecordLock, OciLockBusyError, type OciHeldLock } from './oci-kernel-lock';
import { DockerCliRuntime, ExecFileDockerCli, type OciRuntime } from './oci-runtime';
import { parseAllowedWorkerUidsStrict, parseSocketGroupGidStrict, RuntimeBrokerServer } from './oci-runtime-broker';
import { assertOciStateFilesystem } from './oci-state-filesystem';
import { assertOciStateDir } from './oci-worker';

/**
 * Standalone process entry for tpb-runtime-broker.
 * Sole owner of DOCKER_HOST (rootless user socket only), SQLite WAL, and guest lifecycle.
 * Holds ONLY the control-plane Ed25519 public key, never signing secrets or DB tokens.
 *
 * Offline retirement procedure (`retire`):
 * 1. Stop the live tpb-runtime-broker daemon cleanly.
 * 2. Confirm the broker process has exited and inspect guest/Docker container state.
 * 3. Execute `retire <stateDir> <runId> <cpPubKeyPemPath>` while broker.lock is unheld.
 * The command fails closed if a live broker holds broker.lock, without bumping epoch
 * or binding any socket.
 */

export async function runOfflineRetire(params: {
  stateDir: string;
  runId: string;
  cpPubKeyPath: string;
  runtime: OciRuntime;
}): Promise<{ code: number; stdout: string }> {
  if (!isAcceptableOciRunId(params.runId)) {
    return {
      code: 1,
      stdout: JSON.stringify({
        ok: false,
        code: 'RUN_ID_REJECTED',
        message: 'A valid single-token runId is required for offline retire.',
        qualifiedIsolation: false,
      }),
    };
  }
  const resolvedStateDir = assertOciStateDir(params.stateDir);
  assertOciStateFilesystem(resolvedStateDir);

  if (!fs.existsSync(params.cpPubKeyPath)) {
    return {
      code: 1,
      stdout: JSON.stringify({
        ok: false,
        code: 'KEY_NOT_FOUND',
        message: 'Control-plane public key path does not exist.',
        qualifiedIsolation: false,
      }),
    };
  }
  const cpPubKeyPem = fs.readFileSync(params.cpPubKeyPath, 'utf8');
  const pubKeyObj = crypto.createPublicKey(cpPubKeyPem);
  if (pubKeyObj.asymmetricKeyType !== 'ed25519') {
    return {
      code: 1,
      stdout: JSON.stringify({
        ok: false,
        code: 'CAPABILITY_KEY_INVALID',
        message: 'Control-plane public key must be Ed25519.',
        qualifiedIsolation: false,
      }),
    };
  }

  const dbPath = path.join(resolvedStateDir, 'broker.sqlite');
  const lockPath = path.join(resolvedStateDir, 'broker.lock');
  if (!fs.existsSync(resolvedStateDir) || !fs.existsSync(dbPath)) {
    return {
      code: 1,
      stdout: JSON.stringify({
        ok: false,
        code: 'STORE_NOT_FOUND',
        message: 'Offline retire requires an existing initialized broker state directory (broker.sqlite missing).',
        qualifiedIsolation: false,
      }),
    };
  }

  let lock: OciHeldLock;
  try {
    lock = acquireOciRecordLock(lockPath, 0);
  } catch (err) {
    if (err instanceof OciLockBusyError) {
      return {
        code: 1,
        stdout: JSON.stringify({
          ok: false,
          code: 'BROKER_LOCK_BUSY',
          message:
            'Offline retire refused because another broker owns broker.lock. Procedure: (1) stop tpb-runtime-broker, (2) confirm the broker process has exited and inspect guest/container state, (3) re-run retire.',
          qualifiedIsolation: false,
        }),
      };
    }
    throw err;
  }

  let store: RuntimeBrokerStore | null = null;
  try {
    if (!lock.matches()) {
      return {
        code: 1,
        stdout: JSON.stringify({
          ok: false,
          code: 'BROKER_LOCK_IDENTITY_LOST',
          message: 'Broker lock identity mismatch.',
          qualifiedIsolation: false,
        }),
      };
    }
    store = new RuntimeBrokerStore(dbPath);
    store.adoptExistingEpoch();
    const record = store.getRun(params.runId);
    if (!record || record.state !== 'quarantined_create') {
      return {
        code: 1,
        stdout: JSON.stringify({
          ok: false,
          action: 'unchanged',
          message: 'Run is not in quarantined_create state.',
          qualifiedIsolation: false,
        }),
      };
    }
    if (record.inFlightOpId !== null) {
      return {
        code: 1,
        stdout: JSON.stringify({
          ok: false,
          action: 'unchanged',
          message: 'Run has an operation in flight.',
          qualifiedIsolation: false,
        }),
      };
    }

    const guestId = record.guestId ?? brokerGuestName(record.runId, record.brokerGen);
    let lookup: 'absent' | 'present' | 'unknown' = 'unknown';
    try {
      lookup = await params.runtime.lookupGuest(guestId);
    } catch {
      lookup = 'unknown';
    }
    if (!lock.matches()) {
      return {
        code: 1,
        stdout: JSON.stringify({
          ok: false,
          code: 'BROKER_LOCK_IDENTITY_LOST',
          message: 'Broker lock identity lost before retirement write.',
          qualifiedIsolation: false,
        }),
      };
    }
    if (lookup === 'unknown') {
      return {
        code: 1,
        stdout: JSON.stringify({
          ok: false,
          action: 'unchanged',
          message: 'Guest lookup returned unknown.',
          qualifiedIsolation: false,
        }),
      };
    }
    if (lookup === 'present') {
      const nowMs = Date.now();
      const opId = `offline-reap-${params.runId}-${nowMs}`;
      const dispatched = store.dispatchRecoveryStop({
        runId: params.runId,
        opId,
        reason: 'offline_retire_observed_present',
        nowMs,
      });
      await params.runtime.kill(guestId);
      await params.runtime.remove(guestId);
      const afterLookup = await params.runtime.lookupGuest(guestId).catch(() => 'unknown' as const);
      if (!lock.matches()) {
        return {
          code: 1,
          stdout: JSON.stringify({
            ok: false,
            code: 'BROKER_LOCK_IDENTITY_LOST',
            message: 'Broker lock identity lost during offline retire reap.',
            qualifiedIsolation: false,
          }),
        };
      }
      if (afterLookup !== 'absent') {
        store.completeDockerOp({
          runId: dispatched.record.runId,
          opId,
          nextState: 'cleanup_failed',
          detail: `offline_retire_lookup_${afterLookup}`,
        });
        return {
          code: 1,
          stdout: JSON.stringify({
            ok: false,
            action: 'unchanged',
            message: 'Late guest was present and could not be confirmed removed.',
            qualifiedIsolation: false,
          }),
        };
      }
      store.completeDockerOp({
        runId: dispatched.record.runId,
        opId,
        nextState: 'interrupted',
        terminalOutcome: 'interrupted',
        detail: 'offline_retire_reaped_present',
      });
      const wsDir = path.join(resolvedStateDir, 'workspaces', params.runId);
      try {
        fs.rmSync(wsDir, { recursive: true, force: true });
      } catch {
        // leave workspace for next sweep if rmSync fails
      }
      if (!fs.existsSync(wsDir) && lock.matches()) {
        store.markWorkspaceCleaned(params.runId);
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          action: 'interrupted',
          message: 'Late guest was present, reaped offline, and marked interrupted.',
          qualifiedIsolation: false,
        }),
      };
    }

    store.retireQuarantined(params.runId, true);
    return {
      code: 0,
      stdout: JSON.stringify({
        ok: true,
        action: 'retired_unproven',
        message: 'Absence observed offline and retired_unproven recorded without epoch bump or socket bind.',
        qualifiedIsolation: false,
      }),
    };
  } finally {
    try {
      store?.close();
    } catch {
      // ignore
    }
    lock.release();
  }
}

export async function runBrokerMain(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<{ code: number; stdout: string; server?: RuntimeBrokerServer }> {
  const secrets = controlPlaneSecretNames(env);
  if (secrets.length > 0) {
    return {
      code: 2,
      stdout: `Refusing to start broker. Control-plane secret names present: ${secrets.join(',')}`,
    };
  }
  const command = argv[0];
  if (command === 'serve') {
    const stateDir = argv[1];
    const socketPath = argv[2];
    const pubKeyPath = argv[3];
    if (!stateDir || !socketPath || !pubKeyPath) {
      return { code: 1, stdout: 'Usage: serve <stateDir> <socketPath> <cpPubKeyPemPath>' };
    }
    const cpPubKeyPem = fs.readFileSync(pubKeyPath, 'utf8');
    const allowSameUid = env.TPB_BROKER_ALLOW_SAME_UID_COOPERATIVE === '1';
    const allowedUidsRaw = env.TPB_BROKER_ALLOWED_WORKER_UIDS;
    const brokerUid = typeof process.getuid === 'function' ? process.getuid() : undefined;
    let allowedWorkerUids: number[] | undefined;
    try {
      if ((process.platform === 'linux' && !allowSameUid) || allowedUidsRaw !== undefined) {
        allowedWorkerUids = parseAllowedWorkerUidsStrict(allowedUidsRaw, brokerUid, allowSameUid);
      }
    } catch (err) {
      return {
        code: 2,
        stdout: err instanceof Error ? err.message : 'Invalid TPB_BROKER_ALLOWED_WORKER_UIDS configuration.',
      };
    }

    let socketGroupGid: number | undefined;
    try {
      if (process.platform === 'linux' && !allowSameUid) {
        socketGroupGid = parseSocketGroupGidStrict(env.TPB_BROKER_SOCKET_GID);
      } else if (env.TPB_BROKER_SOCKET_GID !== undefined) {
        socketGroupGid = parseSocketGroupGidStrict(env.TPB_BROKER_SOCKET_GID);
      }
    } catch (err) {
      return {
        code: 2,
        stdout: err instanceof Error ? err.message : 'SOCKET_GID_INVALID: Invalid TPB_BROKER_SOCKET_GID configuration.',
      };
    }

    const broker = new RuntimeBrokerServer({
      stateDir,
      socketPath,
      runtime: new DockerCliRuntime(new ExecFileDockerCli('docker', dockerCliEnvironment(env))),
      controlPlanePublicKeyPem: cpPubKeyPem,
      allowedWorkerUids,
      socketGroupGid,
      allowSameUidCooperativeMode: allowSameUid,
    });
    const started = await broker.start();
    return {
      code: 0,
      stdout: JSON.stringify({
        status: 'listening',
        epoch: started.epoch,
        socketPath: started.socketPath,
        cooperativeSameUidMode: broker.cooperativeSameUidMode,
        qualifiedIsolation: false,
      }),
      server: broker,
    };
  }

  if (command === 'retire') {
    const stateDir = argv[1];
    const runId = argv[2];
    const pubKeyPath = argv[3];
    if (!stateDir || !runId || !pubKeyPath || !isAcceptableOciRunId(runId)) {
      return {
        code: 1,
        stdout: 'Usage (offline only; stop live broker first): retire <stateDir> <runId> <cpPubKeyPemPath>',
      };
    }
    return runOfflineRetire({
      stateDir,
      runId,
      cpPubKeyPath: pubKeyPath,
      runtime: new DockerCliRuntime(new ExecFileDockerCli('docker', dockerCliEnvironment(env))),
    });
  }

  return {
    code: 1,
    stdout:
      'Usage: serve <stateDir> <socketPath> <cpPubKeyPemPath> | retire (offline-only) <stateDir> <runId> <cpPubKeyPemPath>',
  };
}

if (require.main === module) {
  runBrokerMain(process.argv.slice(2), process.env)
    .then((res) => {
      process.stdout.write(`${res.stdout}\n`);
      if (!res.server) {
        process.exitCode = res.code;
        return;
      }
      const stop = () => {
        void res.server?.shutdown().then((out) => {
          process.exitCode = out.clean ? 0 : 1;
        });
      };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    })
    .catch(() => {
      process.stderr.write('OCI runtime broker failed closed.\n');
      process.exitCode = 1;
    });
}
