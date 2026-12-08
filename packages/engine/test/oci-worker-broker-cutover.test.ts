import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  generateEd25519KeyPair,
  mintAdmissionCapability,
  publicKeyPemFromBase64Url,
  WorkerKeyLoadError,
} from '../src/sandbox/oci-broker-auth';
import { BrokerOciRuntime } from '../src/sandbox/oci-broker-client';
import {
  DockerCliRuntime,
  ExecFileDockerCli,
  FakeOciRuntime,
  type OciRuntime,
} from '../src/sandbox/oci-runtime';
import { RuntimeBrokerServer } from '../src/sandbox/oci-runtime-broker';
import { OciWorker } from '../src/sandbox/oci-worker';
import { runWorkerMain } from '../src/sandbox/oci-worker-main';

const DIGEST = `sha256:${'ab'.repeat(32)}`;
const INPUT = Buffer.from('fixture-input');
const INPUT_HASH = crypto.createHash('sha256').update(INPUT).digest('hex');

function makeRequest(runId: string) {
  return {
    runId,
    repositoryKind: 'admitted-fixture' as const,
    fixtureKey: 'lodash-repo' as const,
    expectedImageDigest: DIGEST,
    command: ['/usr/local/bin/node', 'proof.js'],
    inputs: [{ relativePath: 'src/membership.js', sha256: INPUT_HASH, base64: INPUT.toString('base64') }],
    outputPaths: ['proof.json'],
    limits: { timeoutMs: 10_000, maxMemoryMb: 128, cpuCores: 1, maxPids: 32, maxDiskMb: 64 },
  };
}

function makeSocketPath(dir: string, label: string): string {
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\tpb-cutover-${label}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  }
  return path.join(dir, `${label}.sock`);
}

describe('OCI Runtime Broker Stage 3 — Worker cutover, lease heartbeat, and fencing', () => {
  const dirs: string[] = [];
  const brokers: RuntimeBrokerServer[] = [];

  function makeDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tpb-cutover-'));
    dirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (brokers.length > 0) {
      const broker = brokers.pop()!;
      await broker.shutdown().catch(() => undefined);
    }
  });

  afterAll(() => {
    for (const dir of dirs) {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  test('worker refuses DOCKER_HOST, refuses control-plane secrets, and refuses direct DockerCliRuntime', async () => {
    const sock = makeSocketPath(makeDir(), 'refuse');
    expect(() => new BrokerOciRuntime({
      socketPath: sock,
      env: { DOCKER_HOST: 'unix:///run/user/1000/docker.sock', PATH: process.env.PATH ?? '' },
    })).toThrow(/DOCKER_HOST/);

    expect(() => new BrokerOciRuntime({
      socketPath: sock,
      env: { GITHUB_TOKEN: 'ghp_test', PATH: process.env.PATH ?? '' },
    })).toThrow(/GITHUB_TOKEN/);

    const directDocker = new DockerCliRuntime(new ExecFileDockerCli('docker', { PATH: '' }));
    expect(() => new OciWorker({ runtime: directDocker as unknown as BrokerOciRuntime })).toThrow(/BrokerOciRuntime/);
    expect(() => new OciWorker({ runtime: new FakeOciRuntime() as unknown as BrokerOciRuntime })).toThrow(/BrokerOciRuntime/);

    const mainDockerHost = await runWorkerMain(['probe', sock], {
      DOCKER_HOST: 'unix:///run/user/1000/docker.sock',
      PATH: process.env.PATH ?? '',
    });
    expect(mainDockerHost.code).toBe(2);
    expect(mainDockerHost.stdout).toContain('DOCKER_HOST');

    const workerSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'sandbox', 'oci-worker.ts'), 'utf8');
    expect(workerSource).not.toContain('oci-kernel-lock');
    expect(workerSource).not.toContain('oci-process-guest-mutex');
    expect(workerSource).not.toContain('DockerCliRuntime');
    expect(workerSource).not.toContain('ExecFileDockerCli');

    // Persistent workerKeyFile loads cleanly via BrokerOciRuntime & runWorkerMain.
    const keyDir = path.join(makeDir(), 'wk');
    fs.mkdirSync(keyDir, { mode: 0o700 });
    const keyFile = path.join(keyDir, 'worker.key');
    const kp = generateEd25519KeyPair();
    fs.writeFileSync(keyFile, kp.privateKeyPem, { mode: 0o600 });
    const clientWithFile = new BrokerOciRuntime({
      socketPath: sock,
      workerKeyFile: keyFile,
      env: { PATH: process.env.PATH ?? '' },
    });
    expect(clientWithFile.workerPublicKey).toBe(kp.publicKeyBase64Url);
  });

  test('worker completes run via BrokerOciRuntime, renews lease, and rejects missing capability', async () => {
    const dir = makeDir();
    const sock = makeSocketPath(dir, 'full');
    const cp = generateEd25519KeyPair();
    const runtime = new FakeOciRuntime({ imageDigest: DIGEST });
    const broker = new RuntimeBrokerServer({
      stateDir: dir,
      socketPath: sock,
      runtime,
      controlPlanePublicKeyPem: publicKeyPemFromBase64Url(cp.publicKeyBase64Url),
      allowSameUidCooperativeMode: true,
      leaseTtlMs: 3_000,
      sweeperIntervalMs: 0,
    });
    brokers.push(broker);
    await broker.start();

    const client = new BrokerOciRuntime({ socketPath: sock, env: { PATH: process.env.PATH ?? '' } });
    const worker = new OciWorker({ broker: client });

    const missingCap = await worker.run(makeRequest('cutover001'));
    expect(missingCap).toMatchObject({
      status: 'refused',
      code: 'CAPABILITY_MISSING',
      guestStarted: false,
      hostProcessFallback: false,
      qualifiedIsolation: false,
    });

    const capabilityToken = mintAdmissionCapability(
      {
        runId: 'cutover001',
        workerUid: process.platform === 'linux' ? process.getuid!() : 0,
        workerPubKey: client.workerPublicKey,
        repositoryKind: 'admitted-fixture',
        fixtureKey: 'lodash-repo',
        expectedImageDigest: DIGEST,
        command: ['/usr/local/bin/node', 'proof.js'],
        limits: { timeoutMs: 10_000, maxMemoryMb: 128, cpuCores: 1, maxPids: 32, maxDiskMb: 64 },
      },
      cp.privateKeyPem,
    );

    const outcome = await worker.run(makeRequest('cutover001'), { capabilityToken });
    expect(outcome).toMatchObject({
      status: 'completed',
      code: 'COMPLETED',
      exitCode: 0,
      guestStarted: true,
      workspaceMarkedClean: true,
      terminationAccepted: true,
      hostProcessFallback: false,
      qualifiedIsolation: false,
    });
    expect(broker.getStore().getRun('cutover001')?.state).toBe('workspace_cleaned');
    expect(broker.getStore().getRun('cutover001')?.terminalOutcome).toBe('completed');
    expect(runtime.createCalls[0]?.guestName).toBe('tpb-cutover001-g1');
  });

  test('stale worker after lease expiry and generation advancement cannot collect or clean up (ADV-BRK-03)', async () => {
    const dir = makeDir();
    const sock = makeSocketPath(dir, 'stalelease');
    const cp = generateEd25519KeyPair();
    const runtime = new FakeOciRuntime({ imageDigest: DIGEST, behavior: 'hold' });

    const broker = new RuntimeBrokerServer({
      stateDir: dir,
      socketPath: sock,
      runtime,
      controlPlanePublicKeyPem: publicKeyPemFromBase64Url(cp.publicKeyBase64Url),
      allowSameUidCooperativeMode: true,
      leaseTtlMs: 1_200,
      sweeperIntervalMs: 0,
    });
    brokers.push(broker);
    await broker.start();

    const client = new BrokerOciRuntime({ socketPath: sock, env: { PATH: process.env.PATH ?? '' } });
    const worker = new OciWorker({ broker: client });

    const cap = mintAdmissionCapability(
      {
        runId: 'stalelease1',
        workerUid: process.platform === 'linux' ? process.getuid!() : 0,
        workerPubKey: client.workerPublicKey,
        repositoryKind: 'admitted-fixture',
        fixtureKey: 'lodash-repo',
        expectedImageDigest: DIGEST,
        command: ['/usr/local/bin/node', 'proof.js'],
        limits: { timeoutMs: 10_000, maxMemoryMb: 128, cpuCores: 1, maxPids: 32, maxDiskMb: 64 },
      },
      cp.privateKeyPem,
    );

    // Pause renewLease RPCs to simulate a SIGSTOPped worker whose lease expires.
    const originalRenew = client.renewLease.bind(client);
    client.renewLease = async () => {
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      return originalRenew('stalelease1');
    };

    const pending = worker.run(makeRequest('stalelease1'), { capabilityToken: cap });
    await runtime.waitUntilCreated();
    expect(runtime.isRunning('tpb-stalelease1-g1')).toBe(true);

    // Wait past lease expiry (1200ms) and sweep in broker -> advances generation & reaps guest.
    await new Promise((resolve) => setTimeout(resolve, 1_350));
    const sweep = await broker.sweepOnce();
    expect(sweep.expiredLeasesReaped).toEqual(['stalelease1']);
    expect(runtime.isRunning('tpb-stalelease1-g1')).toBe(false);
    expect(broker.getStore().getRun('stalelease1')?.terminalOutcome).toBe('interrupted');

    const outcome = await pending;
    expect(outcome.status).toBe('failed');
    expect(outcome.status).not.toBe('completed');
    expect(outcome.qualifiedIsolation).toBe(false);
    expect(outcome.hostProcessFallback).toBe(false);

    // Attempting a direct collect or stop on the stale session fails with STALE_GENERATION / LEASE_EXPIRED.
    await expect(client.collect('tpb-stalelease1-g1', ['proof.json'], () => undefined)).rejects.toThrow(
      /generation|expired|stale/i,
    );
  });

  test('broker restart fences running worker via epoch bump and sweeper cleans up orphaned guest', async () => {
    const dir = makeDir();
    const sock1 = makeSocketPath(dir, 'restart1');
    const cp = generateEd25519KeyPair();
    const runtime = new FakeOciRuntime({ imageDigest: DIGEST, behavior: 'hold' });

    const broker1 = new RuntimeBrokerServer({
      stateDir: dir,
      socketPath: sock1,
      runtime,
      controlPlanePublicKeyPem: publicKeyPemFromBase64Url(cp.publicKeyBase64Url),
      allowSameUidCooperativeMode: true,
      leaseTtlMs: 10_000,
      sweeperIntervalMs: 0,
    });
    await broker1.start();

    const client = new BrokerOciRuntime({ socketPath: sock1, env: { PATH: process.env.PATH ?? '' } });
    const worker = new OciWorker({ broker: client });
    const cap = mintAdmissionCapability(
      {
        runId: 'brkrestrt1',
        workerUid: process.platform === 'linux' ? process.getuid!() : 0,
        workerPubKey: client.workerPublicKey,
        repositoryKind: 'admitted-fixture',
        fixtureKey: 'lodash-repo',
        expectedImageDigest: DIGEST,
        command: ['/usr/local/bin/node', 'proof.js'],
        limits: { timeoutMs: 10_000, maxMemoryMb: 128, cpuCores: 1, maxPids: 32, maxDiskMb: 64 },
      },
      cp.privateKeyPem,
    );

    const pending = worker.run(makeRequest('brkrestrt1'), { capabilityToken: cap });
    await runtime.waitUntilCreated();
    expect(runtime.isRunning('tpb-brkrestrt1-g1')).toBe(true);

    // Shutdown broker1 and restart broker2 with same SQLite DB & runtime.
    await broker1.shutdown();
    const outcome = await pending;
    expect(outcome.status).toBe('failed');
    expect(outcome.status).not.toBe('completed');

    const sock2 = makeSocketPath(dir, 'restart2');
    const broker2 = new RuntimeBrokerServer({
      stateDir: dir,
      socketPath: sock2,
      runtime: runtime as OciRuntime,
      controlPlanePublicKeyPem: publicKeyPemFromBase64Url(cp.publicKeyBase64Url),
      allowSameUidCooperativeMode: true,
      leaseTtlMs: 10_000,
      sweeperIntervalMs: 0,
    });
    brokers.push(broker2);
    const started2 = await broker2.start();
    expect(started2.epoch).toBe(2);

    // Expired lease from startup fencing is reaped on first sweep.
    const sweep = await broker2.sweepOnce();
    expect(sweep.expiredLeasesReaped).toEqual(['brkrestrt1']);
    expect(runtime.isRunning('tpb-brkrestrt1-g1')).toBe(false);
    expect(broker2.getStore().getRun('brkrestrt1')?.state).toBe('workspace_cleaned');
    expect(broker2.getStore().getRun('brkrestrt1')?.terminalOutcome).toBe('interrupted');
  });

  test('runWorkerMain loads persistent workerKeyFile via argv[4] and TPB_WORKER_KEY_FILE, failing closed on invalid keys and showing usage', async () => {
    const dir = makeDir();
    const sock = makeSocketPath(dir, 'wmainkey');
    const cp = generateEd25519KeyPair();
    const workerKp = generateEd25519KeyPair();
    const runtime = new FakeOciRuntime({ imageDigest: DIGEST });

    const keyDir = path.join(dir, 'wkey');
    fs.mkdirSync(keyDir, { mode: 0o700 });
    const keyPath = path.join(keyDir, 'worker.key');
    fs.writeFileSync(keyPath, workerKp.privateKeyPem, { mode: 0o600 });

    const reqPath = path.join(dir, 'request.json');
    fs.writeFileSync(reqPath, JSON.stringify(makeRequest('wmainkey01')));

    const cap = mintAdmissionCapability(
      {
        runId: 'wmainkey01',
        workerUid: process.platform === 'linux' ? process.getuid!() : 0,
        workerPubKey: workerKp.publicKeyBase64Url,
        repositoryKind: 'admitted-fixture',
        fixtureKey: 'lodash-repo',
        expectedImageDigest: DIGEST,
        command: ['/usr/local/bin/node', 'proof.js'],
        limits: { timeoutMs: 10_000, maxMemoryMb: 128, cpuCores: 1, maxPids: 32, maxDiskMb: 64 },
      },
      cp.privateKeyPem,
    );
    const capPath = path.join(dir, 'cap.token');
    fs.writeFileSync(capPath, cap);

    const broker = new RuntimeBrokerServer({
      stateDir: dir,
      socketPath: sock,
      runtime,
      controlPlanePublicKeyPem: publicKeyPemFromBase64Url(cp.publicKeyBase64Url),
      allowSameUidCooperativeMode: true,
      sweeperIntervalMs: 0,
    });
    brokers.push(broker);
    await broker.start();

    // 1. argv[4] persistent workerKeyFile succeeds.
    const argvRes = await runWorkerMain(['run', reqPath, sock, capPath, keyPath], { PATH: process.env.PATH ?? '' });
    expect(argvRes.code).toBe(0);
    expect(JSON.parse(argvRes.stdout)).toMatchObject({ status: 'completed', exitCode: 0 });

    // 2. TPB_WORKER_KEY_FILE env fallback succeeds on a fresh runId.
    const req2Path = path.join(dir, 'request2.json');
    fs.writeFileSync(req2Path, JSON.stringify(makeRequest('wmainkey02')));
    const cap2 = mintAdmissionCapability(
      {
        runId: 'wmainkey02',
        workerUid: process.platform === 'linux' ? process.getuid!() : 0,
        workerPubKey: workerKp.publicKeyBase64Url,
        repositoryKind: 'admitted-fixture',
        fixtureKey: 'lodash-repo',
        expectedImageDigest: DIGEST,
        command: ['/usr/local/bin/node', 'proof.js'],
        limits: { timeoutMs: 10_000, maxMemoryMb: 128, cpuCores: 1, maxPids: 32, maxDiskMb: 64 },
      },
      cp.privateKeyPem,
    );
    const cap2Path = path.join(dir, 'cap2.token');
    fs.writeFileSync(cap2Path, cap2);
    const envRes = await runWorkerMain(['run', req2Path, sock, cap2Path], {
      PATH: process.env.PATH ?? '',
      TPB_WORKER_KEY_FILE: keyPath,
    });
    expect(envRes.code).toBe(0);
    expect(JSON.parse(envRes.stdout)).toMatchObject({ status: 'completed', exitCode: 0 });

    // 3. Invalid key via argv[4] or TPB_WORKER_KEY_FILE fails closed cleanly.
    const badKeyPath = path.join(keyDir, 'bad.key');
    fs.writeFileSync(badKeyPath, 'NOT-A-PEM-KEY', { mode: 0o600 });
    await expect(
      runWorkerMain(['run', reqPath, sock, capPath, badKeyPath], { PATH: process.env.PATH ?? '' }),
    ).rejects.toThrow(WorkerKeyLoadError);
    await expect(
      runWorkerMain(['run', reqPath, sock, capPath], {
        PATH: process.env.PATH ?? '',
        TPB_WORKER_KEY_FILE: path.join(keyDir, 'nonexistent.key'),
      }),
    ).rejects.toThrow(WorkerKeyLoadError);

    // 4. Usage message documents optional [workerKeyFile] argument.
    const usageRes = await runWorkerMain(['unknown-cmd'], { PATH: process.env.PATH ?? '' });
    expect(usageRes.code).toBe(1);
    expect(usageRes.stdout).toContain('[workerKeyFile]');
  });
});
