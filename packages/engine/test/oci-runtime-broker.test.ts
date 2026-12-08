import { spawn, type ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import {
  canonicalAcquireSigningPayload,
  canonicalFencedRpcSigningPayload,
  generateEd25519KeyPair,
  loadWorkerEd25519KeyPair,
  mintAdmissionCapability,
  publicKeyPemFromBase64Url,
  signWorkerRpcPayload,
  WorkerKeyLoadError,
} from '../src/sandbox/oci-broker-auth';
import type { BrokerRpcRequest, BrokerRpcResponse } from '../src/sandbox/oci-broker-protocol';
import { acquireOciRecordLock } from '../src/sandbox/oci-kernel-lock';
import {
  parseAllowedWorkerUidsStrict,
  parseSocketGroupGidStrict,
  RuntimeBrokerServer,
} from '../src/sandbox/oci-runtime-broker';
import { runBrokerMain, runOfflineRetire } from '../src/sandbox/oci-runtime-broker-main';
import { DockerCliRuntime, FakeOciRuntime, OciGuestError, type DockerCli } from '../src/sandbox/oci-runtime';

const DIGEST = `sha256:${'ab'.repeat(32)}`;
const CHILD = path.join(__dirname, 'oci-broker-child.cjs');

function pipeOrSocket(dir: string, name: string): string {
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\tpb-${name}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  }
  return path.join(dir, `${name}.sock`);
}

function sendRpc(socketPath: string, req: BrokerRpcRequest): Promise<BrokerRpcResponse> {
  return new Promise((resolve, reject) => {
    const client = net.connect(socketPath, () => {
      client.write(`${JSON.stringify(req)}\n`);
    });
    let buf = '';
    client.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl >= 0) {
        const line = buf.slice(0, nl);
        client.destroy();
        resolve(JSON.parse(line) as BrokerRpcResponse);
      }
    });
    client.on('error', reject);
  });
}

function waitForLine(child: ChildProcess, needle: string, timeoutMs = 20_000): Promise<string> {
  return new Promise((resolve, reject) => {
    let out = '';
    let err = '';
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${needle}: ${err || out}`)), timeoutMs);
    child.stdout?.on('data', (chunk) => {
      out += chunk.toString();
      if (out.includes(needle)) {
        clearTimeout(timer);
        resolve(out);
      }
    });
    child.stderr?.on('data', (chunk) => {
      err += chunk.toString();
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Child exited ${code}: ${err || out}`));
    });
  });
}

function readOutputLine(child: ChildProcess, timeoutMs = 20_000): Promise<string> {
  return new Promise((resolve, reject) => {
    let out = '';
    let err = '';
    const timer = setTimeout(() => reject(new Error(`Timed out: ${err || out}`)), timeoutMs);
    child.stdout?.on('data', (c) => {
      out += c.toString();
    });
    child.stderr?.on('data', (c) => {
      err += c.toString();
    });
    child.on('exit', () => {
      clearTimeout(timer);
      resolve(out || err);
    });
  });
}

describe('OCI Runtime Broker Stage 2 — Server, fencing, quarantine, and sweeper', () => {
  const dirs: string[] = [];

  function makeDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tpb-broker-s2-'));
    dirs.push(dir);
    return dir;
  }

  afterAll(() => {
    for (const dir of dirs) {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  function signAcquire(token: string, workerPrivPem: string, ts = Date.now()): BrokerRpcRequest {
    const payload = canonicalAcquireSigningPayload(token, ts);
    return {
      method: 'acquire_run',
      capabilityToken: token,
      workerSignature: signWorkerRpcPayload(payload, workerPrivPem),
      ts,
    };
  }

  type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
  type FencedRequest = Exclude<BrokerRpcRequest, { method: 'probe' } | { method: 'acquire_run' }>;

  function signFenced(
    reqWithoutSig: DistributiveOmit<FencedRequest, 'workerSignature'>,
    workerPrivPem: string,
  ): FencedRequest {
    const draft = { ...reqWithoutSig, workerSignature: '' } as FencedRequest;
    const payload = canonicalFencedRpcSigningPayload(draft);
    draft.workerSignature = signWorkerRpcPayload(payload, workerPrivPem);
    return draft;
  }

  test('refuses startup with control-plane secrets and enforces strict multi-UID rejection on non-Linux without cooperative opt-in', async () => {
    const res = await runBrokerMain(['serve', makeDir(), 'sock', 'pub'], {
      GITHUB_TOKEN: 'secret-val',
      PATH: process.env.PATH ?? '',
    });
    expect(res.code).toBe(2);
    expect(res.stdout).toContain('GITHUB_TOKEN');
    expect(res.stdout).not.toContain('secret-val');

    if (process.platform !== 'linux') {
      const cp = generateEd25519KeyPair();
      expect(
        () =>
          new RuntimeBrokerServer({
            stateDir: makeDir(),
            socketPath: pipeOrSocket(makeDir(), 'strict'),
            runtime: new FakeOciRuntime({ imageDigest: DIGEST }),
            controlPlanePublicKeyPem: publicKeyPemFromBase64Url(cp.publicKeyBase64Url),
          }),
      ).toThrow(/allowSameUidCooperativeMode/);
    }
  });

  test('enforces peer UID binding, rejects cross-worker replay, and caches lost-response results idempotently', async () => {
    const dir = makeDir();
    const sock = pipeOrSocket(dir, 'auth');
    const cp = generateEd25519KeyPair();
    const w1 = generateEd25519KeyPair();
    const w2 = generateEd25519KeyPair();
    let currentPeerUid = 1001;

    const broker = new RuntimeBrokerServer({
      stateDir: dir,
      socketPath: sock,
      runtime: new FakeOciRuntime({ imageDigest: DIGEST }),
      controlPlanePublicKeyPem: publicKeyPemFromBase64Url(cp.publicKeyBase64Url),
      allowSameUidCooperativeMode: true,
      peerCredReader: () => ({ pid: 999, uid: currentPeerUid, gid: 1001 }),
      sweeperIntervalMs: 0,
    });
    await broker.start();

    try {
      const token1 = mintAdmissionCapability(
        {
          runId: 'brkauth001',
          workerUid: process.platform === 'linux' ? 1001 : 0,
          workerPubKey: w1.publicKeyBase64Url,
          repositoryKind: 'admitted-fixture',
          fixtureKey: 'lodash-repo',
          expectedImageDigest: DIGEST,
          command: ['/usr/local/bin/node', 'proof.js'],
          limits: { timeoutMs: 10_000, maxMemoryMb: 128, cpuCores: 1, maxPids: 32, maxDiskMb: 64 },
        },
        cp.privateKeyPem,
      );

      // Worker 2 trying to use Worker 1's capability with Worker 2's PoP key fails signature check.
      const stolenRes = await sendRpc(sock, signAcquire(token1, w2.privateKeyPem));
      expect(stolenRes).toMatchObject({ ok: false, code: 'INVALID_SIGNATURE' });

      // Valid acquire by Worker 1.
      const acq = await sendRpc(sock, signAcquire(token1, w1.privateKeyPem));
      expect(acq).toMatchObject({ ok: true, method: 'acquire_run', runId: 'brkauth001', brokerEpoch: 1, brokerGen: 1 });
      if (!acq.ok || acq.method !== 'acquire_run') throw new Error('expected acquire');

      // Replay of same capability jti fails.
      const replayAcq = await sendRpc(sock, signAcquire(token1, w1.privateKeyPem));
      expect(replayAcq).toMatchObject({ ok: false, code: 'REPLAY' });

      // Create with seq=1.
      const createReq = signFenced(
        {
          method: 'create',
          runId: 'brkauth001',
          brokerEpoch: acq.brokerEpoch,
          brokerGen: acq.brokerGen,
          seq: 1,
          opId: 'op_create_1',
          inputs: [],
        },
        w1.privateKeyPem,
      );
      const created = await sendRpc(sock, createReq);
      expect(created).toMatchObject({ ok: true, method: 'create', guestId: 'tpb-brkauth001-g1' });

      // Simulate lost RPC response: retry exact same seq=1 returns cached result without re-invoking Docker.
      const retried = await sendRpc(sock, createReq);
      expect(retried).toEqual(created);

      // Wait + collect + stop_and_cleanup.
      const waited = await sendRpc(
        sock,
        signFenced(
          {
            method: 'wait',
            runId: 'brkauth001',
            brokerEpoch: 1,
            brokerGen: 1,
            seq: 2,
            opId: 'op_wait_02',
            timeoutMs: 5_000,
          },
          w1.privateKeyPem,
        ),
      );
      expect(waited).toMatchObject({ ok: true, method: 'wait', exitCode: 0 });

      const collected = await sendRpc(
        sock,
        signFenced(
          {
            method: 'collect',
            runId: 'brkauth001',
            brokerEpoch: 1,
            brokerGen: 1,
            seq: 3,
            opId: 'op_collect_3',
            outputPaths: ['proof.json'],
          },
          w1.privateKeyPem,
        ),
      );
      expect(collected).toMatchObject({ ok: true, method: 'collect', exitCode: 0 });

      const stopped = await sendRpc(
        sock,
        signFenced(
          {
            method: 'stop_and_cleanup',
            runId: 'brkauth001',
            brokerEpoch: 1,
            brokerGen: 1,
            seq: 4,
            opId: 'op_stop_04',
            reason: 'completed',
            pendingOutcome: 'completed',
            exitCode: 0,
          },
          w1.privateKeyPem,
        ),
      );
      expect(stopped).toEqual({
        ok: true,
        method: 'stop_and_cleanup',
        terminalOutcome: 'completed',
        state: 'workspace_cleaned',
        terminationAccepted: true,
        workspaceMarkedClean: true,
        qualifiedIsolation: false,
        hostProcessFallback: false,
      });
      expect(fs.existsSync(path.join(dir, 'workspaces', 'brkauth001'))).toBe(false);
    } finally {
      currentPeerUid = 1001;
      void currentPeerUid;
      await broker.shutdown();
    }
  });

  test('quarantines late-completing Docker create after broker crash and initially absent inspect, then reaps via label sweep (ADV-BRK-04 & ADV-BRK-06)', async () => {
    const dir = makeDir();
    const sock1 = pipeOrSocket(dir, 'late1');
    const cp = generateEd25519KeyPair();
    const w1 = generateEd25519KeyPair();
    const expectedUid = process.platform === 'linux' ? process.getuid!() : 0;

    let lateMaterialized = false;
    let reapedLate = false;
    const delayedCli: DockerCli = {
      async exec(args) {
        const head = args[0];
        if (head === 'info') return { code: 0, stdout: Buffer.from(JSON.stringify(['name=rootless'])), stderr: Buffer.alloc(0), spawned: true };
        if (head === 'image') return { code: 0, stdout: Buffer.from(DIGEST), stderr: Buffer.alloc(0), spawned: true };
        if (head === 'create') {
          // Verify --entrypoint "" and generation-qualified name + labels!
          expect(args).toContain('--entrypoint');
          expect(args[args.indexOf('--entrypoint') + 1]).toBe('');
          expect(args).toContain('tpb-latecrt01-g1');
          expect(args).toContain('tpb.run_id=latecrt01');
          expect(args).toContain('tpb.gen=1');
          expect(args).toContain('tpb.epoch=1');
          // Simulate dockerd accepting request while CLI returns ambiguous error / broker crashes.
          return { code: 1, stdout: Buffer.alloc(0), stderr: Buffer.from('daemon connection reset'), spawned: true };
        }
        if (head === 'inspect') {
          if (!lateMaterialized || reapedLate) {
            return { code: 1, stdout: Buffer.alloc(0), stderr: Buffer.from('Error: No such container: tpb-latecrt01-g1'), spawned: true };
          }
          return { code: 0, stdout: Buffer.from('false'), stderr: Buffer.alloc(0), spawned: true };
        }
        if (head === 'ps') {
          if (!lateMaterialized || reapedLate) {
            return { code: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), spawned: true };
          }
          return {
            code: 0,
            stdout: Buffer.from(`${JSON.stringify({
              Names: 'tpb-latecrt01-g1',
              Labels: 'tpb.epoch=1,tpb.gen=1,tpb.run_id=latecrt01',
              State: 'created',
            })}\n`),
            stderr: Buffer.alloc(0),
            spawned: true,
          };
        }
        if (head === 'kill') return { code: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), spawned: true };
        if (head === 'rm') {
          reapedLate = true;
          return { code: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), spawned: true };
        }
        return { code: 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), spawned: true };
      },
    };

    const broker1 = new RuntimeBrokerServer({
      stateDir: dir,
      socketPath: sock1,
      runtime: new DockerCliRuntime(delayedCli),
      controlPlanePublicKeyPem: publicKeyPemFromBase64Url(cp.publicKeyBase64Url),
      allowSameUidCooperativeMode: true,
      sweeperIntervalMs: 0,
    });
    await broker1.start();

    const token = mintAdmissionCapability(
      {
        runId: 'latecrt01',
        workerUid: expectedUid,
        workerPubKey: w1.publicKeyBase64Url,
        repositoryKind: 'admitted-fixture',
        fixtureKey: 'lodash-repo',
        expectedImageDigest: DIGEST,
        command: ['/usr/local/bin/node', 'proof.js'],
        limits: { timeoutMs: 10_000, maxMemoryMb: 128, cpuCores: 1, maxPids: 32, maxDiskMb: 64 },
      },
      cp.privateKeyPem,
    );
    const acq = await sendRpc(sock1, signAcquire(token, w1.privateKeyPem));
    if (!acq.ok || acq.method !== 'acquire_run') throw new Error('expected acquire');

    const createRes = await sendRpc(
      sock1,
      signFenced(
        {
          method: 'create',
          runId: 'latecrt01',
          brokerEpoch: 1,
          brokerGen: 1,
          seq: 1,
          opId: 'op_late_1',
          inputs: [],
        },
        w1.privateKeyPem,
      ),
    );
    expect(createRes).toMatchObject({ ok: false, code: 'CREATE_UNSETTLED' });
    expect(broker1.getStore().getRun('latecrt01')?.state).toBe('quarantined_create');
    expect(fs.existsSync(path.join(dir, 'workspaces', 'latecrt01'))).toBe(true);

    // Sweep while still absent: must stay quarantined_create and retain workspace!
    const sweep1 = await broker1.sweepOnce();
    expect(sweep1.lateContainersReaped).toEqual([]);
    expect(broker1.getStore().getRun('latecrt01')?.state).toBe('quarantined_create');
    expect(fs.existsSync(path.join(dir, 'workspaces', 'latecrt01'))).toBe(true);

    // Operator retires while absent: becomes retired_unproven, workspace retained, runId burned.
    const retired = await broker1.retireQuarantined('latecrt01');
    expect(retired.action).toBe('retired_unproven');
    expect(broker1.getStore().getRun('latecrt01')?.terminalOutcome).toBe('retired_unproven');
    expect(broker1.getStore().getRun('latecrt01')?.daemonCreateUnproven).toBe(true);
    expect(fs.existsSync(path.join(dir, 'workspaces', 'latecrt01'))).toBe(true);

    // Now simulate broker restart + delayed container materializing late in dockerd!
    await broker1.shutdown();
    lateMaterialized = true;

    const sock2 = pipeOrSocket(dir, 'late2');
    const broker2 = new RuntimeBrokerServer({
      stateDir: dir,
      socketPath: sock2,
      runtime: new DockerCliRuntime(delayedCli),
      controlPlanePublicKeyPem: publicKeyPemFromBase64Url(cp.publicKeyBase64Url),
      allowSameUidCooperativeMode: true,
      sweeperIntervalMs: 0,
    });
    const started2 = await broker2.start();
    expect(started2.epoch).toBe(2);

    const sweep2 = await broker2.sweepOnce();
    expect(sweep2.lateContainersReaped).toEqual(['latecrt01']);
    expect(reapedLate).toBe(true);
    expect(broker2.getStore().getRun('latecrt01')?.terminalOutcome).toBe('retired_unproven');

    // Run ID remains permanently burned even after retirement and late reap.
    const dupToken = mintAdmissionCapability(
      {
        runId: 'latecrt01',
        workerUid: expectedUid,
        workerPubKey: w1.publicKeyBase64Url,
        repositoryKind: 'admitted-fixture',
        fixtureKey: 'lodash-repo',
        expectedImageDigest: DIGEST,
        command: ['/usr/local/bin/node', 'proof.js'],
        limits: { timeoutMs: 10_000, maxMemoryMb: 128, cpuCores: 1, maxPids: 32, maxDiskMb: 64 },
        jti: 'jti_burn_check_00001',
      },
      cp.privateKeyPem,
    );
    const dupRes = await sendRpc(sock2, signAcquire(dupToken, w1.privateKeyPem));
    expect(dupRes).toMatchObject({ ok: false, code: 'DUPLICATE_RUN' });
    await broker2.shutdown();
  });

  test('Docker timeout during remove transitions to cleanup_failed and retries safely (ADV-BRK-05)', async () => {
    const dir = makeDir();
    const sock = pipeOrSocket(dir, 'timeoutcln');
    const cp = generateEd25519KeyPair();
    const w1 = generateEd25519KeyPair();
    const expectedUid = process.platform === 'linux' ? process.getuid!() : 0;

    const runtime = new FakeOciRuntime({ imageDigest: DIGEST, behavior: 'remove-fails' });
    const broker = new RuntimeBrokerServer({
      stateDir: dir,
      socketPath: sock,
      runtime,
      controlPlanePublicKeyPem: publicKeyPemFromBase64Url(cp.publicKeyBase64Url),
      allowSameUidCooperativeMode: true,
      sweeperIntervalMs: 0,
    });
    await broker.start();

    try {
      const token = mintAdmissionCapability(
        {
          runId: 'clntimeout1',
          workerUid: expectedUid,
          workerPubKey: w1.publicKeyBase64Url,
          repositoryKind: 'admitted-fixture',
          fixtureKey: 'lodash-repo',
          expectedImageDigest: DIGEST,
          command: ['/usr/local/bin/node', 'proof.js'],
          limits: { timeoutMs: 10_000, maxMemoryMb: 128, cpuCores: 1, maxPids: 32, maxDiskMb: 64 },
        },
        cp.privateKeyPem,
      );
      await sendRpc(sock, signAcquire(token, w1.privateKeyPem));
      await sendRpc(
        sock,
        signFenced(
          { method: 'create', runId: 'clntimeout1', brokerEpoch: 1, brokerGen: 1, seq: 1, opId: 'op_cln_create_1', inputs: [] },
          w1.privateKeyPem,
        ),
      );
      const stopRes = await sendRpc(
        sock,
        signFenced(
          {
            method: 'stop_and_cleanup',
            runId: 'clntimeout1',
            brokerEpoch: 1,
            brokerGen: 1,
            seq: 2,
            opId: 'op_cln_stop_1',
            reason: 'timeout',
            pendingOutcome: 'failed',
            exitCode: null,
          },
          w1.privateKeyPem,
        ),
      );
      expect(stopRes).toMatchObject({ ok: false, code: 'CLEANUP_FAILED' });
      expect(broker.getStore().getRun('clntimeout1')?.state).toBe('cleanup_failed');
      expect(broker.getStore().getRun('clntimeout1')?.terminalOutcome).toBeNull();
      expect(fs.existsSync(path.join(dir, 'workspaces', 'clntimeout1'))).toBe(true);

      // Now remove succeeds on retry -> sweeper transitions cleanup_failed -> interrupted -> workspace_cleaned!
      runtime.remove = async (guestId: string) => {
        runtime.removeCalls.push(guestId);
        // Simulate removal by calling FakeOciRuntime with clean behavior via lookupOverride:
        return { removed: true };
      };
      runtime.lookupOverride = async () => 'absent';
      const sweep = await broker.sweepOnce();
      expect(sweep.cleanupRetried).toEqual(['clntimeout1']);
      expect(sweep.workspacesCleaned).toEqual(['clntimeout1']);
      expect(broker.getStore().getRun('clntimeout1')?.state).toBe('workspace_cleaned');
      expect(broker.getStore().getRun('clntimeout1')?.terminalOutcome).toBe('failed');
      expect(fs.existsSync(path.join(dir, 'workspaces', 'clntimeout1'))).toBe(false);
    } finally {
      await broker.shutdown();
    }
  });

  test('cross-process singleton prevents second broker takeover while first lives (and recovers after SIGKILL) (ADV-BRK-07)', async () => {
    const dir = makeDir();
    const sock1 = pipeOrSocket(dir, 'xproc1');
    const sock2 = pipeOrSocket(dir, 'xproc2');

    const child1 = spawn(process.execPath, [CHILD, 'serve', dir, sock1], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const line1 = await waitForLine(child1, 'READY');
    expect(line1).toContain('READY 1');

    // Second broker process must fail closed on broker.lock!
    const child2 = spawn(process.execPath, [CHILD, 'serve', dir, sock2], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const out2 = await readOutputLine(child2);
    expect(out2).toContain('busy');

    // Kill first broker (SIGKILL equivalent on Windows/Linux), lock released by OS, next broker starts with epoch 2!
    const exit1 = readOutputLine(child1).catch(() => '');
    child1.kill();
    await exit1;

    const child3 = spawn(process.execPath, [CHILD, 'serve', dir, sock2], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const line3 = await waitForLine(child3, 'READY');
    expect(line3).toContain('READY 2');
    const exit3 = readOutputLine(child3).catch(() => '');
    child3.kill();
    await exit3;
    expect(fs.existsSync(path.join(dir, 'broker.lock'))).toBe(true);
  }, 45_000);

  test('split-brain epoch bump inside SQLite halts old broker before Docker spawn (ADV-BRK-07)', async () => {
    const dir = makeDir();
    const sock = pipeOrSocket(dir, 'split');
    const cp = generateEd25519KeyPair();
    const w1 = generateEd25519KeyPair();
    const expectedUid = process.platform === 'linux' ? process.getuid!() : 0;

    let halted = false;
    const runtime = new FakeOciRuntime({ imageDigest: DIGEST });
    const broker = new RuntimeBrokerServer({
      stateDir: dir,
      socketPath: sock,
      runtime,
      controlPlanePublicKeyPem: publicKeyPemFromBase64Url(cp.publicKeyBase64Url),
      allowSameUidCooperativeMode: true,
      sweeperIntervalMs: 0,
      onEpochSuperseded: () => {
        halted = true;
      },
    });
    await broker.start();

    const token = mintAdmissionCapability(
      {
        runId: 'splitrun01',
        workerUid: expectedUid,
        workerPubKey: w1.publicKeyBase64Url,
        repositoryKind: 'admitted-fixture',
        fixtureKey: 'lodash-repo',
        expectedImageDigest: DIGEST,
        command: ['/usr/local/bin/node', 'proof.js'],
        limits: { timeoutMs: 10_000, maxMemoryMb: 128, cpuCores: 1, maxPids: 32, maxDiskMb: 64 },
      },
      cp.privateKeyPem,
    );
    await sendRpc(sock, signAcquire(token, w1.privateKeyPem));

    // Simulate external split-brain broker incrementing epoch in SQLite WAL.
    expect(broker.getStore().__testForceBumpEpoch()).toBe(2);

    const res = await sendRpc(
      sock,
      signFenced(
        { method: 'create', runId: 'splitrun01', brokerEpoch: 1, brokerGen: 1, seq: 1, opId: 'op_split_1', inputs: [] },
        w1.privateKeyPem,
      ),
    );
    expect(res).toMatchObject({ ok: false, code: 'EPOCH_SUPERSEDED' });
    expect(runtime.createCalls).toHaveLength(0);
    expect(halted).toBe(true);
    await broker.shutdown();
    void OciGuestError;
  });

  test('post-collect worker abandonment reaps expired stop_dispatched run after absent confirmation and preserves unknown workspaces (HIGH-1)', async () => {
    const dir = makeDir();
    const sock = pipeOrSocket(dir, 'postcollect');
    const cp = generateEd25519KeyPair();
    const w1 = generateEd25519KeyPair();
    const expectedUid = process.platform === 'linux' ? process.getuid!() : 0;

    const runtime = new FakeOciRuntime({ imageDigest: DIGEST });
    const broker = new RuntimeBrokerServer({
      stateDir: dir,
      socketPath: sock,
      runtime,
      controlPlanePublicKeyPem: publicKeyPemFromBase64Url(cp.publicKeyBase64Url),
      allowSameUidCooperativeMode: true,
      leaseTtlMs: 1_000,
      sweeperIntervalMs: 0,
    });
    await broker.start();

    try {
      const cap1 = mintAdmissionCapability(
        {
          runId: 'postcol001',
          workerUid: expectedUid,
          workerPubKey: w1.publicKeyBase64Url,
          repositoryKind: 'admitted-fixture',
          fixtureKey: 'lodash-repo',
          expectedImageDigest: DIGEST,
          command: ['/usr/local/bin/node', 'proof.js'],
          limits: { timeoutMs: 10_000, maxMemoryMb: 128, cpuCores: 1, maxPids: 32, maxDiskMb: 64 },
        },
        cp.privateKeyPem,
      );
      await sendRpc(sock, signAcquire(cap1, w1.privateKeyPem));
      await sendRpc(
        sock,
        signFenced({ method: 'create', runId: 'postcol001', brokerEpoch: 1, brokerGen: 1, seq: 1, opId: 'op_pc_create', inputs: [] }, w1.privateKeyPem),
      );
      await sendRpc(
        sock,
        signFenced({ method: 'wait', runId: 'postcol001', brokerEpoch: 1, brokerGen: 1, seq: 2, opId: 'op_pc_wait', timeoutMs: 5_000 }, w1.privateKeyPem),
      );
      const col = await sendRpc(
        sock,
        signFenced({ method: 'collect', runId: 'postcol001', brokerEpoch: 1, brokerGen: 1, seq: 3, opId: 'op_pc_collect', outputPaths: ['proof.json'] }, w1.privateKeyPem),
      );
      expect(col).toMatchObject({ ok: true, method: 'collect' });
      expect(broker.getStore().getRun('postcol001')?.state).toBe('stop_dispatched');
      expect(broker.getStore().getRun('postcol001')?.inFlightOpId).toBeNull();
      expect(fs.existsSync(path.join(dir, 'workspaces', 'postcol001'))).toBe(true);

      // Worker abandons run; lease expires while broker remains alive -> first sweep encounters unknown lookup!
      await new Promise((r) => setTimeout(r, 1_150));
      runtime.lookupOverride = async () => 'unknown';
      const sweepUnknown = await broker.sweepOnce();
      expect(sweepUnknown.expiredLeasesReaped).toEqual([]);
      expect(broker.getStore().getRun('postcol001')?.state).toBe('cleanup_failed');
      expect(broker.getStore().getRun('postcol001')?.terminalOutcome).toBeNull();
      expect(fs.existsSync(path.join(dir, 'workspaces', 'postcol001'))).toBe(true);

      // Next sweep confirms guest removal/absence -> terminal interrupted committed and workspace deleted.
      runtime.lookupOverride = null;
      const sweepClean = await broker.sweepOnce();
      expect(sweepClean.cleanupRetried).toEqual(['postcol001']);
      expect(sweepClean.workspacesCleaned).toEqual(['postcol001']);
      expect(broker.getStore().getRun('postcol001')?.state).toBe('workspace_cleaned');
      expect(broker.getStore().getRun('postcol001')?.terminalOutcome).toBe('interrupted');
      expect(fs.existsSync(path.join(dir, 'workspaces', 'postcol001'))).toBe(false);

      // Repeated sweep is idempotent.
      const sweepAgain = await broker.sweepOnce();
      expect(sweepAgain.expiredLeasesReaped).toEqual([]);
      expect(sweepAgain.cleanupRetried).toEqual([]);
      expect(sweepAgain.workspacesCleaned).toEqual([]);

      // Also test direct stop_dispatched -> sweepOnce reap path without cleanup_failed detour.
      const cap2 = mintAdmissionCapability(
        {
          runId: 'postcol002',
          workerUid: expectedUid,
          workerPubKey: w1.publicKeyBase64Url,
          repositoryKind: 'admitted-fixture',
          fixtureKey: 'lodash-repo',
          expectedImageDigest: DIGEST,
          command: ['/usr/local/bin/node', 'proof.js'],
          limits: { timeoutMs: 10_000, maxMemoryMb: 128, cpuCores: 1, maxPids: 32, maxDiskMb: 64 },
        },
        cp.privateKeyPem,
      );
      await sendRpc(sock, signAcquire(cap2, w1.privateKeyPem));
      await sendRpc(
        sock,
        signFenced({ method: 'create', runId: 'postcol002', brokerEpoch: 1, brokerGen: 1, seq: 1, opId: 'op_pc2_create', inputs: [] }, w1.privateKeyPem),
      );
      await sendRpc(
        sock,
        signFenced({ method: 'wait', runId: 'postcol002', brokerEpoch: 1, brokerGen: 1, seq: 2, opId: 'op_pc2_wait', timeoutMs: 5_000 }, w1.privateKeyPem),
      );
      await sendRpc(
        sock,
        signFenced({ method: 'collect', runId: 'postcol002', brokerEpoch: 1, brokerGen: 1, seq: 3, opId: 'op_pc2_collect', outputPaths: ['proof.json'] }, w1.privateKeyPem),
      );
      await new Promise((r) => setTimeout(r, 1_150));
      const directSweep = await broker.sweepOnce();
      expect(directSweep.expiredLeasesReaped).toEqual(['postcol002']);
      expect(directSweep.workspacesCleaned).toEqual(['postcol002']);
      expect(broker.getStore().getRun('postcol002')?.state).toBe('workspace_cleaned');
      expect(broker.getStore().getRun('postcol002')?.terminalOutcome).toBe('interrupted');

      // Stale worker waking up post-reap gets STALE_GENERATION.
      const lateStop = await sendRpc(
        sock,
        signFenced(
          { method: 'stop_and_cleanup', runId: 'postcol002', brokerEpoch: 1, brokerGen: 1, seq: 4, opId: 'op_pc2_stop', reason: 'completed', pendingOutcome: 'completed', exitCode: 0 },
          w1.privateKeyPem,
        ),
      );
      expect(lateStop).toMatchObject({ ok: false, code: 'STALE_GENERATION' });
    } finally {
      await broker.shutdown();
    }
  });

  test('pre-create stop_and_cleanup enforces lease, UID, sequence, generation, and rejects completed-before-create (MEDIUM-1)', async () => {
    const dir = makeDir();
    const sock = pipeOrSocket(dir, 'prestop');
    const cp = generateEd25519KeyPair();
    const w1 = generateEd25519KeyPair();
    let currentPeerUid = 1001;

    const broker = new RuntimeBrokerServer({
      stateDir: dir,
      socketPath: sock,
      runtime: new FakeOciRuntime({ imageDigest: DIGEST }),
      controlPlanePublicKeyPem: publicKeyPemFromBase64Url(cp.publicKeyBase64Url),
      allowSameUidCooperativeMode: true,
      peerCredReader: () => ({ pid: 500, uid: currentPeerUid, gid: 1001 }),
      leaseTtlMs: 1_000,
      sweeperIntervalMs: 0,
    });
    await broker.start();

    try {
      const capPre = mintAdmissionCapability(
        {
          runId: 'prestop001',
          workerUid: process.platform === 'linux' ? 1001 : 0,
          workerPubKey: w1.publicKeyBase64Url,
          repositoryKind: 'admitted-fixture',
          fixtureKey: 'lodash-repo',
          expectedImageDigest: DIGEST,
          command: ['/usr/local/bin/node', 'proof.js'],
          limits: { timeoutMs: 10_000, maxMemoryMb: 128, cpuCores: 1, maxPids: 32, maxDiskMb: 64 },
        },
        cp.privateKeyPem,
      );
      await sendRpc(sock, signAcquire(capPre, w1.privateKeyPem));

      // Completed before create rejected.
      const completedEarly = await sendRpc(
        sock,
        signFenced(
          { method: 'stop_and_cleanup', runId: 'prestop001', brokerEpoch: 1, brokerGen: 1, seq: 1, opId: 'op_pre_cmp', reason: 'completed', pendingOutcome: 'completed', exitCode: 0 },
          w1.privateKeyPem,
        ),
      );
      expect(completedEarly).toMatchObject({ ok: false, code: 'INVALID_TRANSITION' });

      // Stale generation rejected.
      const staleGen = await sendRpc(
        sock,
        signFenced(
          { method: 'stop_and_cleanup', runId: 'prestop001', brokerEpoch: 1, brokerGen: 99, seq: 1, opId: 'op_pre_gen', reason: 'cancelled', pendingOutcome: 'cancelled', exitCode: null },
          w1.privateKeyPem,
        ),
      );
      expect(staleGen).toMatchObject({ ok: false, code: 'STALE_GENERATION' });

      // Mismatched UID on Linux rejected.
      if (process.platform === 'linux') {
        currentPeerUid = 1002;
        const badUid = await sendRpc(
          sock,
          signFenced(
            { method: 'stop_and_cleanup', runId: 'prestop001', brokerEpoch: 1, brokerGen: 1, seq: 1, opId: 'op_pre_uid', reason: 'cancelled', pendingOutcome: 'cancelled', exitCode: null },
            w1.privateKeyPem,
          ),
        );
        expect(badUid).toMatchObject({ ok: false, code: 'UNAUTHORIZED' });
        currentPeerUid = 1001;
      }

      // Advance lastSeq via recover_status(seq=2), then verify replayed seq=2 on stop_and_cleanup is rejected.
      const recRes = await sendRpc(
        sock,
        signFenced({ method: 'recover_status', runId: 'prestop001', brokerEpoch: 1, brokerGen: 1, seq: 2, opId: 'op_pre_rec2' }, w1.privateKeyPem),
      );
      expect(recRes).toMatchObject({ ok: true, method: 'recover_status' });

      const replaySeq = await sendRpc(
        sock,
        signFenced(
          { method: 'stop_and_cleanup', runId: 'prestop001', brokerEpoch: 1, brokerGen: 1, seq: 2, opId: 'op_pre_rep2', reason: 'cancelled', pendingOutcome: 'cancelled', exitCode: null },
          w1.privateKeyPem,
        ),
      );
      expect(replaySeq).toMatchObject({ ok: false, code: 'REPLAY_SEQUENCE' });

      // Wait until lease expires -> pre-create cancellation must reject LEASE_EXPIRED.
      await new Promise((r) => setTimeout(r, 1_150));
      const expiredCancel = await sendRpc(
        sock,
        signFenced(
          { method: 'stop_and_cleanup', runId: 'prestop001', brokerEpoch: 1, brokerGen: 1, seq: 3, opId: 'op_pre_exp3', reason: 'cancelled', pendingOutcome: 'cancelled', exitCode: null },
          w1.privateKeyPem,
        ),
      );
      expect(expiredCancel).toMatchObject({ ok: false, code: 'LEASE_EXPIRED' });
    } finally {
      await broker.shutdown();
    }
  });

  test('recovery writes fail closed without mutating SQLite when broker lock identity is lost (MEDIUM-3)', async () => {
    const dir = makeDir();
    const sock = pipeOrSocket(dir, 'locklost');
    const cp = generateEd25519KeyPair();
    const w1 = generateEd25519KeyPair();
    const expectedUid = process.platform === 'linux' ? process.getuid!() : 0;

    let lockOwned = true;
    let haltedCount = 0;
    const runtime = new FakeOciRuntime({ imageDigest: DIGEST, behavior: 'create-ambiguous' });
    const broker = new RuntimeBrokerServer({
      stateDir: dir,
      socketPath: sock,
      runtime,
      controlPlanePublicKeyPem: publicKeyPemFromBase64Url(cp.publicKeyBase64Url),
      allowSameUidCooperativeMode: true,
      sweeperIntervalMs: 0,
      lockAcquirer: (lockPath) => {
        const inner = acquireOciRecordLock(lockPath, 0);
        return {
          lockPath: inner.lockPath,
          matches: () => lockOwned && inner.matches(),
          release: () => inner.release(),
        };
      },
      onEpochSuperseded: () => {
        haltedCount += 1;
      },
    });
    await broker.start();

    const cap = mintAdmissionCapability(
      {
        runId: 'locklost01',
        workerUid: expectedUid,
        workerPubKey: w1.publicKeyBase64Url,
        repositoryKind: 'admitted-fixture',
        fixtureKey: 'lodash-repo',
        expectedImageDigest: DIGEST,
        command: ['/usr/local/bin/node', 'proof.js'],
        limits: { timeoutMs: 10_000, maxMemoryMb: 128, cpuCores: 1, maxPids: 32, maxDiskMb: 64 },
      },
      cp.privateKeyPem,
    );
    await sendRpc(sock, signAcquire(cap, w1.privateKeyPem));

    // Flip lock ownership off inside lookupGuest right before quarantine SQLite write.
    runtime.lookupOverride = async () => {
      lockOwned = false;
      return 'absent';
    };

    const res = await sendRpc(
      sock,
      signFenced({ method: 'create', runId: 'locklost01', brokerEpoch: 1, brokerGen: 1, seq: 1, opId: 'op_ll_crt', inputs: [] }, w1.privateKeyPem),
    );
    expect(res).toMatchObject({ ok: false, code: 'BROKER_LOCK_IDENTITY_LOST' });

    // Reopen SQLite directly to verify run stayed in create_dispatched and did NOT commit quarantined_create.
    await new Promise((r) => setTimeout(r, 150));
    expect(haltedCount).toBe(1);
    const { RuntimeBrokerStore } = await import('../src/sandbox/oci-broker-store');
    const inspectStore = new RuntimeBrokerStore(path.join(dir, 'broker.sqlite'));
    try {
      const row = inspectStore.getRun('locklost01');
      expect(row?.state).toBe('create_dispatched');
      expect(row?.terminalOutcome).toBeNull();
    } finally {
      inspectStore.close();
    }

    // Also test stop_and_cleanup losing lock before terminal outcome / cleanup_failed write.
    const dir2 = makeDir();
    const sock2 = pipeOrSocket(dir2, 'locklost2');
    let lockOwned2 = true;
    const runtime2 = new FakeOciRuntime({ imageDigest: DIGEST });
    const broker2 = new RuntimeBrokerServer({
      stateDir: dir2,
      socketPath: sock2,
      runtime: runtime2,
      controlPlanePublicKeyPem: publicKeyPemFromBase64Url(cp.publicKeyBase64Url),
      allowSameUidCooperativeMode: true,
      sweeperIntervalMs: 0,
      lockAcquirer: (lockPath) => {
        const inner = acquireOciRecordLock(lockPath, 0);
        return {
          lockPath: inner.lockPath,
          matches: () => lockOwned2 && inner.matches(),
          release: () => inner.release(),
        };
      },
    });
    await broker2.start();
    const cap2 = mintAdmissionCapability(
      {
        runId: 'locklost02',
        workerUid: expectedUid,
        workerPubKey: w1.publicKeyBase64Url,
        repositoryKind: 'admitted-fixture',
        fixtureKey: 'lodash-repo',
        expectedImageDigest: DIGEST,
        command: ['/usr/local/bin/node', 'proof.js'],
        limits: { timeoutMs: 10_000, maxMemoryMb: 128, cpuCores: 1, maxPids: 32, maxDiskMb: 64 },
      },
      cp.privateKeyPem,
    );
    await sendRpc(sock2, signAcquire(cap2, w1.privateKeyPem));
    await sendRpc(
      sock2,
      signFenced({ method: 'create', runId: 'locklost02', brokerEpoch: 1, brokerGen: 1, seq: 1, opId: 'op_ll2_crt', inputs: [] }, w1.privateKeyPem),
    );
    runtime2.lookupOverride = async () => {
      lockOwned2 = false;
      return 'absent';
    };
    const stopRes = await sendRpc(
      sock2,
      signFenced(
        { method: 'stop_and_cleanup', runId: 'locklost02', brokerEpoch: 1, brokerGen: 1, seq: 2, opId: 'op_ll2_stp', reason: 'failed', pendingOutcome: 'failed', exitCode: 1 },
        w1.privateKeyPem,
      ),
    );
    expect(stopRes).toMatchObject({ ok: false, code: 'BROKER_LOCK_IDENTITY_LOST' });
    await new Promise((r) => setTimeout(r, 150));
    const inspectStore2 = new RuntimeBrokerStore(path.join(dir2, 'broker.sqlite'));
    try {
      const row2 = inspectStore2.getRun('locklost02');
      expect(row2?.state).toBe('stop_dispatched');
      expect(row2?.terminalOutcome).toBeNull();
    } finally {
      inspectStore2.close();
    }
  });

  test('offline retire fails on live broker.lock contention without bumping epoch or binding socket, and succeeds offline (MEDIUM-2)', async () => {
    const dir = makeDir();
    const sock = pipeOrSocket(dir, 'retirelive');
    const cp = generateEd25519KeyPair();
    const w1 = generateEd25519KeyPair();
    const expectedUid = process.platform === 'linux' ? process.getuid!() : 0;
    const pubPath = path.join(dir, 'cp-pub.pem');
    fs.writeFileSync(pubPath, publicKeyPemFromBase64Url(cp.publicKeyBase64Url), 'utf8');

    const runtime = new FakeOciRuntime({ imageDigest: DIGEST, behavior: 'create-ambiguous' });
    const broker = new RuntimeBrokerServer({
      stateDir: dir,
      socketPath: sock,
      runtime,
      controlPlanePublicKeyPem: fs.readFileSync(pubPath, 'utf8'),
      allowSameUidCooperativeMode: true,
      sweeperIntervalMs: 0,
    });
    await broker.start();

    const cap = mintAdmissionCapability(
      {
        runId: 'offretire1',
        workerUid: expectedUid,
        workerPubKey: w1.publicKeyBase64Url,
        repositoryKind: 'admitted-fixture',
        fixtureKey: 'lodash-repo',
        expectedImageDigest: DIGEST,
        command: ['/usr/local/bin/node', 'proof.js'],
        limits: { timeoutMs: 10_000, maxMemoryMb: 128, cpuCores: 1, maxPids: 32, maxDiskMb: 64 },
      },
      cp.privateKeyPem,
    );
    await sendRpc(sock, signAcquire(cap, w1.privateKeyPem));
    await sendRpc(
      sock,
      signFenced({ method: 'create', runId: 'offretire1', brokerEpoch: 1, brokerGen: 1, seq: 1, opId: 'op_or_crt', inputs: [] }, w1.privateKeyPem),
    );
    expect(broker.getStore().getRun('offretire1')?.state).toBe('quarantined_create');
    expect(broker.currentEpoch).toBe(1);

    // While live broker holds broker.lock, CLI retire must fail with BROKER_LOCK_BUSY, no epoch bump, and no temp socket.
    const busy = await runBrokerMain(['retire', dir, 'offretire1', pubPath], { PATH: process.env.PATH ?? '' });
    expect(busy.code).toBe(1);
    const busyJson = JSON.parse(busy.stdout) as { code: string; message: string };
    expect(busyJson.code).toBe('BROKER_LOCK_BUSY');
    expect(busyJson.message).toContain('stop tpb-runtime-broker');
    expect(fs.readdirSync(dir).some((name) => name.startsWith('retire-') && name.endsWith('.sock'))).toBe(false);
    expect(broker.getStore().getRun('offretire1')?.state).toBe('quarantined_create');
    expect(broker.currentEpoch).toBe(1);

    // Stop live broker cleanly, confirm offline retire works without bumping epoch or creating a socket.
    await broker.shutdown();
    const offline = await runOfflineRetire({
      stateDir: dir,
      runId: 'offretire1',
      cpPubKeyPath: pubPath,
      runtime,
    });
    expect(offline.code).toBe(0);
    const offJson = JSON.parse(offline.stdout) as { ok: boolean; action: string };
    expect(offJson).toMatchObject({ ok: true, action: 'retired_unproven' });
    expect(fs.readdirSync(dir).some((name) => name.startsWith('retire-') && name.endsWith('.sock'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'workspaces', 'offretire1'))).toBe(true);

    const { RuntimeBrokerStore } = await import('../src/sandbox/oci-broker-store');
    const verifyStore = new RuntimeBrokerStore(path.join(dir, 'broker.sqlite'));
    try {
      expect(verifyStore.adoptExistingEpoch()).toBe(1);
      const rec = verifyStore.getRun('offretire1');
      expect(rec?.state).toBe('retired_unproven');
      expect(rec?.terminalOutcome).toBe('retired_unproven');
      expect(rec?.daemonCreateUnproven).toBe(true);
    } finally {
      verifyStore.close();
    }
  });

  test('enforces strict TPB_BROKER_ALLOWED_WORKER_UIDS validation and fails closed on invalid configs', async () => {
    expect(() => parseAllowedWorkerUidsStrict(undefined, 1000, false)).toThrow(/ALLOWED_WORKER_UIDS_REQUIRED/);
    expect(() => parseAllowedWorkerUidsStrict('   ', 1000, false)).toThrow(/ALLOWED_WORKER_UIDS_REQUIRED/);
    expect(() => parseAllowedWorkerUidsStrict('2002,,2003', 1000, false)).toThrow(/ALLOWED_WORKER_UIDS_EMPTY_ENTRY/);
    expect(() => parseAllowedWorkerUidsStrict('2002,', 1000, false)).toThrow(/ALLOWED_WORKER_UIDS_EMPTY_ENTRY/);
    expect(() => parseAllowedWorkerUidsStrict('2002abc', 1000, false)).toThrow(/ALLOWED_WORKER_UIDS_MALFORMED/);
    expect(() => parseAllowedWorkerUidsStrict('-1', 1000, false)).toThrow(/ALLOWED_WORKER_UIDS_MALFORMED/);
    expect(() => parseAllowedWorkerUidsStrict('1.5', 1000, false)).toThrow(/ALLOWED_WORKER_UIDS_MALFORMED/);
    expect(() => parseAllowedWorkerUidsStrict('0', 1000, false)).toThrow(/ROOT_WORKER_UID_FORBIDDEN/);
    expect(() => parseAllowedWorkerUidsStrict('2002,0', 1000, false)).toThrow(/ROOT_WORKER_UID_FORBIDDEN/);
    expect(() => parseAllowedWorkerUidsStrict('2002,2002', 1000, false)).toThrow(/ALLOWED_WORKER_UIDS_DUPLICATE/);
    expect(() => parseAllowedWorkerUidsStrict('1000,2002', 1000, false)).toThrow(/BROKER_UID_IN_ALLOWLIST/);
    expect(parseAllowedWorkerUidsStrict('2002, 2003', 1000, false)).toEqual([2002, 2003]);

    const dir = makeDir();
    const pubPath = path.join(dir, 'cp-pub.pem');
    fs.writeFileSync(pubPath, publicKeyPemFromBase64Url(generateEd25519KeyPair().publicKeyBase64Url), 'utf8');

    const badAllow = await runBrokerMain(['serve', dir, pipeOrSocket(dir, 'badallow'), pubPath], {
      PATH: process.env.PATH ?? '',
      TPB_BROKER_ALLOW_SAME_UID_COOPERATIVE: '1',
      TPB_BROKER_ALLOWED_WORKER_UIDS: '2002,bad,2002',
    });
    expect(badAllow.code).toBe(2);
    expect(badAllow.stdout).toContain('ALLOWED_WORKER_UIDS');

    const badGid = await runBrokerMain(['serve', dir, pipeOrSocket(dir, 'badgid'), pubPath], {
      PATH: process.env.PATH ?? '',
      TPB_BROKER_ALLOW_SAME_UID_COOPERATIVE: '1',
      TPB_BROKER_ALLOWED_WORKER_UIDS: '2002',
      TPB_BROKER_SOCKET_GID: 'not-a-gid',
    });
    expect(badGid.code).toBe(2);
    expect(badGid.stdout).toContain('SOCKET_GID_INVALID');

    const rootGid = await runBrokerMain(['serve', dir, pipeOrSocket(dir, 'rootgid'), pubPath], {
      PATH: process.env.PATH ?? '',
      TPB_BROKER_ALLOW_SAME_UID_COOPERATIVE: '1',
      TPB_BROKER_ALLOWED_WORKER_UIDS: '2002',
      TPB_BROKER_SOCKET_GID: '0',
    });
    expect(rootGid.code).toBe(2);
    expect(rootGid.stdout).toContain('ROOT_SOCKET_GID_FORBIDDEN');

    if (process.platform === 'linux') {
      const missingStrict = await runBrokerMain(['serve', dir, pipeOrSocket(dir, 'missstrict'), pubPath], {
        PATH: process.env.PATH ?? '',
      });
      expect(missingStrict.code).toBe(2);
      expect(missingStrict.stdout).toContain('ALLOWED_WORKER_UIDS_REQUIRED');

      const missingGidStrict = await runBrokerMain(['serve', dir, pipeOrSocket(dir, 'missgidstrict'), pubPath], {
        PATH: process.env.PATH ?? '',
        TPB_BROKER_ALLOWED_WORKER_UIDS: '2002',
      });
      expect(missingGidStrict.code).toBe(2);
      expect(missingGidStrict.stdout).toContain('SOCKET_GID_REQUIRED');
    }
  });

  test('gates probe and fenced RPCs via peer UID allowlist and defense-in-depth handleRpc check', async () => {
    const dir = makeDir();
    const sock = pipeOrSocket(dir, 'probeauth');
    const cp = generateEd25519KeyPair();
    const w1 = generateEd25519KeyPair();
    const w2 = generateEd25519KeyPair();
    let probeCalls = 0;

    const runtime = new FakeOciRuntime({ imageDigest: DIGEST });
    const origProbe = runtime.probe.bind(runtime);
    runtime.probe = async () => {
      probeCalls += 1;
      return origProbe();
    };

    const broker = new RuntimeBrokerServer({
      stateDir: dir,
      socketPath: sock,
      runtime,
      controlPlanePublicKeyPem: publicKeyPemFromBase64Url(cp.publicKeyBase64Url),
      allowedWorkerUids: [2002, 2003],
      allowSameUidCooperativeMode: true,
      sweeperIntervalMs: 0,
    });
    await broker.start();

    try {
      // Defense-in-depth: handleRpc checks peerUid policy directly even without socket layer (on Linux).
      const directUnauthorized = await (
        broker as unknown as { handleRpc: (req: BrokerRpcRequest, uid: number) => Promise<BrokerRpcResponse> }
      ).handleRpc({ method: 'probe', expectedImageDigest: DIGEST }, 9999);
      if (process.platform === 'linux') {
        expect(directUnauthorized).toMatchObject({ ok: false, code: 'UNAUTHORIZED_UID' });
        expect(probeCalls).toBe(0);
      } else {
        expect(directUnauthorized).toMatchObject({ ok: true, method: 'probe' });
      }

      const directAllowed = await (
        broker as unknown as { handleRpc: (req: BrokerRpcRequest, uid: number) => Promise<BrokerRpcResponse> }
      ).handleRpc({ method: 'probe', expectedImageDigest: DIGEST }, 2002);
      expect(directAllowed).toMatchObject({ ok: true, method: 'probe' });

      // Cross-worker isolation under allowlisted UIDs 2002 and 2003.
      const capForW1 = mintAdmissionCapability(
        {
          runId: 'crosswkr01',
          workerUid: 2002,
          workerPubKey: w1.publicKeyBase64Url,
          repositoryKind: 'admitted-fixture',
          fixtureKey: 'lodash-repo',
          expectedImageDigest: DIGEST,
          command: ['/usr/local/bin/node', 'proof.js'],
          limits: { timeoutMs: 10_000, maxMemoryMb: 128, cpuCores: 1, maxPids: 32, maxDiskMb: 64 },
        },
        cp.privateKeyPem,
      );
      const dispatchRaw = (
        broker as unknown as { dispatchRawJson: (line: string, uid: number) => Promise<BrokerRpcResponse> }
      ).dispatchRawJson.bind(broker);
      // Worker 2 (2003) using W2's PoP key OR even W1's PoP key cannot acquire W1's run.
      expect(await dispatchRaw(JSON.stringify(signAcquire(capForW1, w2.privateKeyPem)), 2003)).toMatchObject({
        ok: false,
        code: 'INVALID_SIGNATURE',
      });
      expect(await dispatchRaw(JSON.stringify(signAcquire(capForW1, w1.privateKeyPem)), 2003)).toMatchObject({
        ok: false,
        code: 'UNAUTHORIZED',
      });
      expect(await dispatchRaw(JSON.stringify(signAcquire(capForW1, w1.privateKeyPem)), 2002)).toMatchObject({
        ok: true,
        method: 'acquire_run',
      });
      // Worker 2 (2003) cannot send fenced create for Worker 1's run with W2 key OR stolen W1 key.
      expect(
        await dispatchRaw(
          JSON.stringify(
            signFenced(
              { method: 'create', runId: 'crosswkr01', brokerEpoch: 1, brokerGen: 1, seq: 1, opId: 'op_crosswkr_2', inputs: [] },
              w2.privateKeyPem,
            ),
          ),
          2003,
        ),
      ).toMatchObject({ ok: false, code: 'INVALID_SIGNATURE' });
      expect(
        await dispatchRaw(
          JSON.stringify(
            signFenced(
              { method: 'create', runId: 'crosswkr01', brokerEpoch: 1, brokerGen: 1, seq: 1, opId: 'op_crosswkr_3', inputs: [] },
              w1.privateKeyPem,
            ),
          ),
          2003,
        ),
      ).toMatchObject({ ok: false, code: 'UNAUTHORIZED' });
    } finally {
      await broker.shutdown();
    }
  });

  test('loads persistent worker Ed25519 key safely and rejects hardlinks, directories, and invalid encodings without leaking secrets', () => {
    const dir = makeDir();
    const keyDir = path.join(dir, 'wkey');
    fs.mkdirSync(keyDir, { mode: 0o700 });
    const keyPath = path.join(keyDir, 'worker.key');
    const kp = generateEd25519KeyPair();
    fs.writeFileSync(keyPath, kp.privateKeyPem, { mode: 0o600 });

    const loaded = loadWorkerEd25519KeyPair(keyPath);
    expect(loaded.publicKeyBase64Url).toBe(kp.publicKeyBase64Url);

    // Directory instead of regular file rejected cleanly.
    expect(() => loadWorkerEd25519KeyPair(keyDir)).toThrow(WorkerKeyLoadError);

    // Hardlink (nlink === 2) rejected cleanly.
    const hardlinkPath = path.join(keyDir, 'worker-link.key');
    fs.linkSync(keyPath, hardlinkPath);
    try {
      expect(() => loadWorkerEd25519KeyPair(keyPath)).toThrow(/hard-link/i);
    } finally {
      fs.rmSync(hardlinkPath, { force: true });
    }

    // Non-Ed25519 (RSA) key rejected without leaking key PEM material in message.
    const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const rsaPem = rsa.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
    const rsaPath = path.join(keyDir, 'rsa.key');
    fs.writeFileSync(rsaPath, rsaPem, { mode: 0o600 });
    try {
      loadWorkerEd25519KeyPair(rsaPath);
      throw new Error('expected RSA rejection');
    } catch (err) {
      expect(err).toBeInstanceOf(WorkerKeyLoadError);
      expect((err as WorkerKeyLoadError).code).toBe('WORKER_KEY_TYPE_INVALID');
      expect((err as Error).message).not.toContain('BEGIN PRIVATE KEY');
    }

    // Symlink rejected (on Linux directly via O_NOFOLLOW; on Windows when symlink creation permitted).
    const symPath = path.join(keyDir, 'worker-sym.key');
    let symCreated = false;
    try {
      fs.symlinkSync(keyPath, symPath);
      symCreated = true;
    } catch {
      symCreated = false;
    }
    if (symCreated) {
      let symErr: unknown;
      try {
        loadWorkerEd25519KeyPair(symPath);
      } catch (err) {
        symErr = err;
      } finally {
        fs.rmSync(symPath, { force: true });
      }
      expect(symErr).toBeDefined();
      expect(symErr).toBeInstanceOf(WorkerKeyLoadError);
      expect((symErr as WorkerKeyLoadError).code).toBe('WORKER_KEY_SYMLINK_FORBIDDEN');
      expect((symErr as Error).message).not.toContain('BEGIN PRIVATE KEY');
      expect((symErr as Error).message).not.toContain(kp.privateKeyPem.trim());
    }
  });

  test('validates parseSocketGroupGidStrict and rejects root GID 0', () => {
    expect(parseSocketGroupGidStrict('2002')).toBe(2002);
    expect(parseSocketGroupGidStrict(' 3001 ')).toBe(3001);
    expect(() => parseSocketGroupGidStrict(undefined)).toThrow(/SOCKET_GID_REQUIRED/);
    expect(() => parseSocketGroupGidStrict('')).toThrow(/SOCKET_GID_REQUIRED/);
    expect(() => parseSocketGroupGidStrict('   ')).toThrow(/SOCKET_GID_REQUIRED/);
    expect(() => parseSocketGroupGidStrict('0')).toThrow(/ROOT_SOCKET_GID_FORBIDDEN/);
    expect(() => parseSocketGroupGidStrict('-1')).toThrow(/SOCKET_GID_INVALID/);
    expect(() => parseSocketGroupGidStrict('abc')).toThrow(/SOCKET_GID_INVALID/);
    expect(() => parseSocketGroupGidStrict('9999999999999999999')).toThrow(/SOCKET_GID_INVALID/);
  });

  test('rejects invalid worker key encodings, sizes, traversal segments, and balances all fds on every path', () => {
    const dir = makeDir();
    const keyDir = path.join(dir, 'wkey-strict');
    fs.mkdirSync(keyDir, { mode: 0o700 });
    const kp = generateEd25519KeyPair();

    // Valid key must exist before testing traversal segment ('..') rejection.
    const validPath = path.join(keyDir, 'valid.key');
    fs.writeFileSync(validPath, kp.privateKeyPem, { mode: 0o600 });

    // Traversal segment ('..') rejected before path normalization/resolve.
    expect(() => loadWorkerEd25519KeyPair(`${keyDir}${path.sep}..${path.sep}wkey-strict${path.sep}valid.key`)).toThrow(/\.\./i);

    // Empty (0-byte) key rejected cleanly.
    const emptyPath = path.join(keyDir, 'empty.key');
    fs.writeFileSync(emptyPath, '', { mode: 0o600 });
    expect(() => loadWorkerEd25519KeyPair(emptyPath)).toThrow(/empty or exceeds limit/i);

    // Oversized (> 16 KiB) key rejected cleanly.
    const hugePath = path.join(keyDir, 'huge.key');
    fs.writeFileSync(hugePath, `${kp.privateKeyPem}${'A'.repeat(16_500)}`, { mode: 0o600 });
    expect(() => loadWorkerEd25519KeyPair(hugePath)).toThrow(/empty or exceeds limit/i);

    // Multi-block PEM and stray-text PEM rejected without leaking PEM bytes.
    const multiBlockPath = path.join(keyDir, 'multi.key');
    fs.writeFileSync(multiBlockPath, `${kp.privateKeyPem}\n${kp.privateKeyPem}`, { mode: 0o600 });
    try {
      loadWorkerEd25519KeyPair(multiBlockPath);
      throw new Error('expected multi-block PEM rejection');
    } catch (err) {
      expect(err).toBeInstanceOf(WorkerKeyLoadError);
      expect((err as WorkerKeyLoadError).code).toBe('WORKER_KEY_ENCODING_INVALID');
      expect((err as Error).message).not.toContain('BEGIN PRIVATE KEY');
    }

    const strayTextPath = path.join(keyDir, 'stray.key');
    fs.writeFileSync(strayTextPath, `comment before\n${kp.privateKeyPem}`, { mode: 0o600 });
    expect(() => loadWorkerEd25519KeyPair(strayTextPath)).toThrow(/strict Ed25519 PKCS#8 PEM/i);

    // Track fs.openSync / fs.closeSync across both valid load and error paths to verify zero fd leaks.

    const origOpen = fs.openSync;
    const origClose = fs.closeSync;
    const opened: number[] = [];
    const closed = new Set<number>();
    const openSpy = jest.spyOn(fs, 'openSync').mockImplementation((...args: Parameters<typeof fs.openSync>) => {
      const fd = origOpen(...args);
      opened.push(fd);
      return fd;
    });
    const closeSpy = jest.spyOn(fs, 'closeSync').mockImplementation((fd: number) => {
      closed.add(fd);
      return origClose(fd);
    });

    try {
      expect(loadWorkerEd25519KeyPair(validPath).publicKeyBase64Url).toBe(kp.publicKeyBase64Url);
      expect(opened.length).toBeGreaterThan(0);
      expect(opened.every((fd) => closed.has(fd))).toBe(true);

      opened.length = 0;
      closed.clear();
      expect(() => loadWorkerEd25519KeyPair(multiBlockPath)).toThrow(WorkerKeyLoadError);
      expect(opened.every((fd) => closed.has(fd))).toBe(true);

      opened.length = 0;
      closed.clear();
      expect(() => loadWorkerEd25519KeyPair(emptyPath)).toThrow(WorkerKeyLoadError);
      expect(opened.every((fd) => closed.has(fd))).toBe(true);

      opened.length = 0;
      closed.clear();
      expect(() => loadWorkerEd25519KeyPair(path.join(keyDir, 'missing.key'))).toThrow(WorkerKeyLoadError);
      expect(opened.every((fd) => closed.has(fd))).toBe(true);
    } finally {
      openSpy.mockRestore();
      closeSpy.mockRestore();
    }
  });

  test('does not delete unexpected non-socket objects at Unix socketPath and enforces Linux strict socket checks', async () => {
    if (process.platform !== 'linux') {
      // Non-socket filesystem checks apply to AF_UNIX paths (Windows uses named pipes).
      return;
    }

    const dir = makeDir();
    const cp = generateEd25519KeyPair();
    const cpPubPem = publicKeyPemFromBase64Url(cp.publicKeyBase64Url);
    const sockDir = path.join(dir, 'sockdir');
    fs.mkdirSync(sockDir, { mode: 0o2710 });
    fs.chmodSync(sockDir, 0o2710);

    // Pre-existing regular file must block start without being deleted.
    const regularSock = path.join(sockDir, 'regular.sock');
    fs.writeFileSync(regularSock, 'sentinel-do-not-delete', { mode: 0o600 });
    const regBroker = new RuntimeBrokerServer({
      stateDir: path.join(dir, 'state-reg'),
      socketPath: regularSock,
      runtime: new FakeOciRuntime({ imageDigest: DIGEST }),
      controlPlanePublicKeyPem: cpPubPem,
      allowSameUidCooperativeMode: true,
      sweeperIntervalMs: 0,
    });
    await expect(regBroker.start()).rejects.toThrow(/BROKER_SOCKET_PATH_UNEXPECTED/);
    expect(fs.readFileSync(regularSock, 'utf8')).toBe('sentinel-do-not-delete');

    // Pre-existing directory must block start without being deleted.
    const dirSock = path.join(sockDir, 'dir.sock');
    fs.mkdirSync(dirSock, { mode: 0o700 });
    const dirBroker = new RuntimeBrokerServer({
      stateDir: path.join(dir, 'state-dir'),
      socketPath: dirSock,
      runtime: new FakeOciRuntime({ imageDigest: DIGEST }),
      controlPlanePublicKeyPem: cpPubPem,
      allowSameUidCooperativeMode: true,
      sweeperIntervalMs: 0,
    });
    await expect(dirBroker.start()).rejects.toThrow(/BROKER_SOCKET_PATH_UNEXPECTED/);
    expect(fs.lstatSync(dirSock).isDirectory()).toBe(true);

    // Pre-existing dangling symlink must block start without being deleted.
    const symSock = path.join(sockDir, 'sym.sock');
    fs.symlinkSync(path.join(sockDir, 'dangling-target'), symSock);
    const symBroker = new RuntimeBrokerServer({
      stateDir: path.join(dir, 'state-sym'),
      socketPath: symSock,
      runtime: new FakeOciRuntime({ imageDigest: DIGEST }),
      controlPlanePublicKeyPem: cpPubPem,
      allowSameUidCooperativeMode: true,
      sweeperIntervalMs: 0,
    });
    await expect(symBroker.start()).rejects.toThrow(/BROKER_SOCKET_SYMLINK_FORBIDDEN/);
    expect(fs.lstatSync(symSock).isSymbolicLink()).toBe(true);

    // Strict Linux real net.connect socket round-trip with injected peerCredReader
    // (application-level authorization evidence; does NOT prove multi-UID OS isolation).
    const myGid = process.getgid?.() || 1000;
    const missingStrictDir = path.join(dir, 'missing-strict-dir');
    const missingDirBroker = new RuntimeBrokerServer({
      stateDir: path.join(dir, 'state-missing'),
      socketPath: path.join(missingStrictDir, 'broker.sock'),
      runtime: new FakeOciRuntime({ imageDigest: DIGEST }),
      controlPlanePublicKeyPem: cpPubPem,
      allowedWorkerUids: [2002],
      socketGroupGid: myGid,
      allowSameUidCooperativeMode: false,
      sweeperIntervalMs: 0,
    });
    await expect(missingDirBroker.start()).rejects.toThrow(/BROKER_SOCKET_DIR_MISSING/);
    expect(fs.existsSync(missingStrictDir)).toBe(false);

    // 03710 (sticky bit) and 06710 (setuid bit) must both be rejected by strict exact-02710 validation.
    for (const [label, mode] of [
      ['sticky', 0o3710],
      ['setuid', 0o6710],
    ] as const) {
      const badModeDir = path.join(dir, `bad-mode-${label}`);
      fs.mkdirSync(badModeDir, { mode });
      fs.chmodSync(badModeDir, mode);
      expect(fs.lstatSync(badModeDir).mode & 0o7777).toBe(mode);
      const badModeBroker = new RuntimeBrokerServer({
        stateDir: path.join(dir, `state-bad-${label}`),
        socketPath: path.join(badModeDir, 'broker.sock'),
        runtime: new FakeOciRuntime({ imageDigest: DIGEST }),
        controlPlanePublicKeyPem: cpPubPem,
        allowedWorkerUids: [2002],
        socketGroupGid: myGid,
        allowSameUidCooperativeMode: false,
        sweeperIntervalMs: 0,
      });
      await expect(badModeBroker.start()).rejects.toThrow(/exact mode 2710/i);
    }

    let activePeerUid = 2002;
    let probeCalls = 0;
    const rt = new FakeOciRuntime({ imageDigest: DIGEST });
    const origProbe = rt.probe.bind(rt);
    rt.probe = async () => {
      probeCalls += 1;
      return origProbe();
    };
    const strictSock = path.join(sockDir, 'strict-rt.sock');
    const strictBroker = new RuntimeBrokerServer({
      stateDir: path.join(dir, 'state-strict-rt'),
      socketPath: strictSock,
      runtime: rt,
      controlPlanePublicKeyPem: cpPubPem,
      allowedWorkerUids: [2002],
      socketGroupGid: myGid,
      allowSameUidCooperativeMode: false,
      peerCredReader: () => ({ uid: activePeerUid, gid: myGid, pid: 4242 }),
      sweeperIntervalMs: 0,
    });
    await strictBroker.start();
    try {
      activePeerUid = 2002;
      const okResp = await sendRpc(strictSock, { method: 'probe', expectedImageDigest: DIGEST });
      expect(okResp).toMatchObject({ ok: true, method: 'probe' });
      expect(probeCalls).toBe(1);

      activePeerUid = 9999;
      const deniedResp = await sendRpc(strictSock, { method: 'probe', expectedImageDigest: DIGEST });
      expect(deniedResp).toMatchObject({ ok: false, code: 'UNAUTHORIZED_UID' });
      expect(probeCalls).toBe(1);

      activePeerUid = process.getuid!();
      const sameUidResp = await sendRpc(strictSock, { method: 'probe', expectedImageDigest: DIGEST });
      expect(sameUidResp).toMatchObject({ ok: false, code: 'SAME_UID_FORBIDDEN' });
      expect(probeCalls).toBe(1);
    } finally {
      await strictBroker.shutdown();
    }
  });
});
