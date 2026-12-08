import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  canonicalAcquireSigningPayload,
  canonicalFencedRpcSigningPayload,
  generateEd25519KeyPair,
  mintAdmissionCapability,
  publicKeyPemFromBase64Url,
  signWorkerRpcPayload,
  verifyAdmissionCapability,
  verifyWorkerRpcSignature,
} from '../src/sandbox/oci-broker-auth';
import { parseBrokerRpcRequest } from '../src/sandbox/oci-broker-protocol';
import {
  BrokerEpochSupersededError,
  BrokerStoreRejectionError,
  RuntimeBrokerStore,
} from '../src/sandbox/oci-broker-store';

const DIGEST = `sha256:${'ab'.repeat(32)}`;

describe('OCI Runtime Broker Stage 1 — SQLite WAL state store and Ed25519 auth', () => {
  const dirs: string[] = [];

  function makeDb(): { dir: string; dbPath: string; store: RuntimeBrokerStore } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tpb-broker-s1-'));
    dirs.push(dir);
    const dbPath = path.join(dir, 'broker.sqlite');
    const store = new RuntimeBrokerStore(dbPath);
    return { dir, dbPath, store };
  }

  function makeCap(overrides: Partial<{
    runId: string;
    workerUid: number;
    workerPubKey: string;
    exp: number;
    jti: string;
    nowMs: number;
    cpPriv: string;
  }> = {}) {
    const cp = generateEd25519KeyPair();
    const worker = generateEd25519KeyPair();
    const nowMs = overrides.nowMs ?? Date.now();
    const token = mintAdmissionCapability(
      {
        runId: overrides.runId ?? 'brkrun0001',
        workerUid: overrides.workerUid ?? 1001,
        workerPubKey: overrides.workerPubKey ?? worker.publicKeyBase64Url,
        repositoryKind: 'admitted-fixture',
        fixtureKey: 'lodash-repo',
        expectedImageDigest: DIGEST,
        command: ['/usr/local/bin/node', 'proof.js'],
        limits: { timeoutMs: 10_000, maxMemoryMb: 128, cpuCores: 1, maxPids: 32, maxDiskMb: 64 },
        exp: overrides.exp ?? nowMs + 60_000,
        jti: overrides.jti ?? 'jti_0123456789abcdef',
        nowMs,
      },
      overrides.cpPriv ?? cp.privateKeyPem,
    );
    return {
      cpPubPem: publicKeyPemFromBase64Url(cp.publicKeyBase64Url),
      cpPrivPem: cp.privateKeyPem,
      worker,
      token,
      nowMs,
    };
  }

  afterAll(() => {
    for (const dir of dirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('verifies Ed25519 admission capabilities and rejects forged, expired, or wrong-PoP requests', () => {
    const { cpPubPem, worker, token, nowMs } = makeCap();
    const verified = verifyAdmissionCapability(token, cpPubPem, nowMs);
    expect(verified.ok).toBe(true);
    if (!verified.ok) throw new Error('expected valid');
    expect(verified.claims.runId).toBe('brkrun0001');
    expect(verified.claims.workerUid).toBe(1001);

    const otherKey = generateEd25519KeyPair();
    const wrongSig = verifyAdmissionCapability(
      token,
      publicKeyPemFromBase64Url(otherKey.publicKeyBase64Url),
      nowMs,
    );
    expect(wrongSig).toMatchObject({ ok: false, code: 'INVALID_SIGNATURE' });

    const tampered = `${token.slice(0, -4)}AAAA`;
    expect(verifyAdmissionCapability(tampered, cpPubPem, nowMs)).toMatchObject({
      ok: false,
      code: 'INVALID_SIGNATURE',
    });

    const expired = verifyAdmissionCapability(token, cpPubPem, nowMs + 120_000);
    expect(expired).toMatchObject({ ok: false, code: 'CAPABILITY_EXPIRED' });

    const acquirePayload = canonicalAcquireSigningPayload(token, nowMs);
    const workerSig = signWorkerRpcPayload(acquirePayload, worker.privateKeyPem);
    expect(verifyWorkerRpcSignature(acquirePayload, workerSig, worker.publicKeyBase64Url)).toBe(true);
    expect(verifyWorkerRpcSignature(acquirePayload, workerSig, otherKey.publicKeyBase64Url)).toBe(false);

    const fencedPayload = canonicalFencedRpcSigningPayload({
      method: 'create',
      runId: 'brkrun0001',
      brokerEpoch: 1,
      brokerGen: 1,
      seq: 1,
      opId: 'op_12345678',
      workerSignature: 'unused',
      inputs: [],
    });
    const fencedSig = signWorkerRpcPayload(fencedPayload, worker.privateKeyPem);
    expect(verifyWorkerRpcSignature(fencedPayload, fencedSig, worker.publicKeyBase64Url)).toBe(true);
    const alteredPayload = canonicalFencedRpcSigningPayload({
      method: 'create',
      runId: 'brkrun0001',
      brokerEpoch: 1,
      brokerGen: 1,
      seq: 1,
      opId: 'op_12345678',
      workerSignature: 'unused',
      inputs: [{ relativePath: 'evil.js', sha256: 'ab'.repeat(32), base64: 'eA==' }],
    });
    expect(verifyWorkerRpcSignature(alteredPayload, fencedSig, worker.publicKeyBase64Url)).toBe(false);
  });

  test('enforces single-use runId, atomic jti replay protection, UID binding, and sequence monotonicity', () => {
    const { store } = makeDb();
    try {
      const boot = store.startupBumpEpochAndReconcile(1_000);
      expect(boot.epoch).toBe(1);

      const { cpPubPem, cpPrivPem, worker, token, nowMs } = makeCap({ runId: 'singleuse01', workerUid: 1001 });
      const verified = verifyAdmissionCapability(token, cpPubPem, nowMs);
      if (!verified.ok) throw new Error('expected valid');

      expect(() => store.acquireRun(verified.claims, 1002, 60_000, nowMs)).toThrow(/Peer UID/);

      const acquired = store.acquireRun(verified.claims, 1001, 60_000, nowMs);
      expect(acquired.state).toBe('admitted');
      expect(acquired.brokerEpoch).toBe(1);
      expect(acquired.brokerGen).toBe(1);

      // Same jti replay rejected even with different runId check or same runId.
      expect(() => store.acquireRun(verified.claims, 1001, 60_000, nowMs + 1)).toThrow(BrokerStoreRejectionError);
      try {
        store.acquireRun(verified.claims, 1001, 60_000, nowMs + 1);
      } catch (err) {
        expect((err as BrokerStoreRejectionError).code).toBe('REPLAY');
      }

      // Different jti with same runId is still rejected as DUPLICATE_RUN.
      const dupToken = mintAdmissionCapability(
        {
          ...verified.claims,
          jti: 'jti_different_9876543210',
          exp: nowMs + 60_000,
          nowMs,
        },
        cpPrivPem,
      );
      const dupVerified = verifyAdmissionCapability(dupToken, cpPubPem, nowMs);
      if (!dupVerified.ok) throw new Error('expected valid');
      try {
        store.acquireRun(dupVerified.claims, 1001, 60_000, nowMs + 2);
        throw new Error('expected duplicate refusal');
      } catch (err) {
        expect((err as BrokerStoreRejectionError).code).toBe('DUPLICATE_RUN');
      }

      // Sequence monotonicity & idempotent caching on renewLease.
      const r1 = store.renewLease({
        runId: 'singleuse01',
        brokerEpoch: 1,
        brokerGen: 1,
        peerUid: 1001,
        seq: 1,
        opId: 'op_renew_01',
        nowMs: nowMs + 100,
      });
      expect(r1.kind).toBe('renewed');
      const r1Replay = store.renewLease({
        runId: 'singleuse01',
        brokerEpoch: 1,
        brokerGen: 1,
        peerUid: 1001,
        seq: 1,
        opId: 'op_renew_01',
        nowMs: nowMs + 150,
      });
      expect(r1Replay.kind).toBe('cached');
      expect(() =>
        store.renewLease({
          runId: 'singleuse01',
          brokerEpoch: 1,
          brokerGen: 1,
          peerUid: 1001,
          seq: 1,
          opId: 'op_renew_02',
          nowMs: nowMs + 200,
        }),
      ).not.toThrow(); // same seq returns cached response for idempotency

      // Lower seq (< lastSeq) rejected when not matching lastOpSeq.
      store.renewLease({
        runId: 'singleuse01',
        brokerEpoch: 1,
        brokerGen: 1,
        peerUid: 1001,
        seq: 2,
        opId: 'op_renew_03',
        nowMs: nowMs + 250,
      });
      try {
        store.renewLease({
          runId: 'singleuse01',
          brokerEpoch: 1,
          brokerGen: 1,
          peerUid: 1001,
          seq: 1,
          opId: 'op_renew_04',
          nowMs: nowMs + 300,
        });
        throw new Error('expected replay sequence error');
      } catch (err) {
        expect((err as BrokerStoreRejectionError).code).toBe('REPLAY_SEQUENCE');
      }
      expect(worker.publicKeyBase64Url).toBeTruthy();
    } finally {
      store.close();
    }
  });

  test('enforces full lifecycle transitions, terminal outcome immutability, and workspace cleanup guards', () => {
    const { store } = makeDb();
    try {
      store.startupBumpEpochAndReconcile(1_000);
      const { cpPubPem, cpPrivPem, token, nowMs } = makeCap({ runId: 'fullcycle1', workerUid: 1001 });
      const v = verifyAdmissionCapability(token, cpPubPem, nowMs);
      if (!v.ok) throw new Error('expected valid');
      store.acquireRun(v.claims, 1001, 60_000, nowMs);

      const d1 = store.dispatchWorkerDockerOp({
        runId: 'fullcycle1',
        brokerEpoch: 1,
        brokerGen: 1,
        peerUid: 1001,
        seq: 1,
        opId: 'op_create_1',
        targetState: 'create_dispatched',
        opName: 'docker_create',
        nowMs: nowMs + 10,
      });
      expect(d1.kind).toBe('dispatched');
      if (d1.kind !== 'dispatched') throw new Error('expected dispatched');
      expect(d1.guestId).toBe('tpb-fullcycle1-g1');

      // Concurrent dispatch while op is in flight must be rejected.
      try {
        store.dispatchWorkerDockerOp({
          runId: 'fullcycle1',
          brokerEpoch: 1,
          brokerGen: 1,
          peerUid: 1001,
          seq: 2,
          opId: 'op_stop_concurrent',
          targetState: 'stop_dispatched',
          opName: 'docker_stop',
          nowMs: nowMs + 20,
        });
        throw new Error('expected in-flight rejection');
      } catch (err) {
        expect((err as BrokerStoreRejectionError).code).toBe('OPERATION_IN_PROGRESS');
      }

      // Workspace cleanup forbidden in create_dispatched and running.
      expect(() => store.markWorkspaceCleaned('fullcycle1', nowMs + 25)).toThrow(/Cannot clean workspace/);

      store.completeDockerOp({
        runId: 'fullcycle1',
        opId: 'op_create_1',
        nextState: 'running',
        cachedOpSeq: 1,
        cachedResultJson: JSON.stringify({ ok: true, method: 'create', guestId: 'tpb-fullcycle1-g1' }),
        nowMs: nowMs + 30,
      });
      expect(() => store.markWorkspaceCleaned('fullcycle1', nowMs + 35)).toThrow(/Cannot clean workspace/);

      const d2 = store.dispatchWorkerDockerOp({
        runId: 'fullcycle1',
        brokerEpoch: 1,
        brokerGen: 1,
        peerUid: 1001,
        seq: 2,
        opId: 'op_collect_1',
        targetState: 'collect_dispatched',
        opName: 'docker_collect',
        nowMs: nowMs + 40,
      });
      expect(d2.kind).toBe('dispatched');
      store.completeDockerOp({
        runId: 'fullcycle1',
        opId: 'op_collect_1',
        nextState: 'stop_dispatched',
        pendingOutcome: 'completed',
        exitCode: 0,
        nowMs: nowMs + 50,
      });
      // Simulate stop_dispatched re-using same opId or completing stop: dispatch stop requires in_flight NULL,
      // wait: collect_dispatched -> stop_dispatched kept opId if transitioning directly, so test completing stop_dispatched.
      expect(store.getRun('fullcycle1')?.state).toBe('stop_dispatched');

      // Cannot clean workspace while stop_dispatched.
      expect(() => store.markWorkspaceCleaned('fullcycle1', nowMs + 55)).toThrow();

      // Worker dispatches stop_and_cleanup from stop_dispatched (seq 3).
      const d3 = store.dispatchWorkerDockerOp({
        runId: 'fullcycle1',
        brokerEpoch: 1,
        brokerGen: 1,
        peerUid: 1001,
        seq: 3,
        opId: 'op_stop_1',
        targetState: 'stop_dispatched',
        opName: 'docker_stop_and_remove',
        pendingOutcome: 'completed',
        nowMs: nowMs + 58,
      });
      expect(d3.kind).toBe('dispatched');

      // Complete stop -> completed.
      const completed = store.completeDockerOp({
        runId: 'fullcycle1',
        opId: 'op_stop_1',
        nextState: 'completed',
        terminalOutcome: 'completed',
        cachedOpSeq: 3,
        cachedResultJson: JSON.stringify({ ok: true, method: 'stop_and_cleanup', terminalOutcome: 'completed' }),
        nowMs: nowMs + 60,
      });
      expect(completed.terminalOutcome).toBe('completed');

      const cleaned = store.markWorkspaceCleaned('fullcycle1', nowMs + 70);
      expect(cleaned.state).toBe('workspace_cleaned');
      expect(cleaned.terminalOutcome).toBe('completed');

      // Run ID cannot be reused even after workspace_cleaned.
      const reuseCap = mintAdmissionCapability(
        {
          ...v.claims,
          jti: 'jti_reuse_after_clean_001',
          exp: nowMs + 60_000,
          nowMs,
        },
        cpPrivPem,
      );
      const vReuse = verifyAdmissionCapability(reuseCap, cpPubPem, nowMs);
      if (!vReuse.ok) throw new Error('expected valid');
      try {
        store.acquireRun(vReuse.claims, 1001, 60_000, nowMs + 80);
        throw new Error('expected DUPLICATE_RUN');
      } catch (err) {
        expect((err as BrokerStoreRejectionError).code).toBe('DUPLICATE_RUN');
      }
    } finally {
      store.close();
    }
  });

  test('startup reconciliation quarantines create_dispatched, marks stop/collect cleanup_failed, fences running, and bumps epoch', () => {
    const { dbPath, store } = makeDb();
    const now = Date.now();
    store.startupBumpEpochAndReconcile(now);

    const { cpPubPem, cpPrivPem } = makeCap();
    const worker = generateEd25519KeyPair();

    const acquire = (runId: string, jti: string) => {
      const tok = mintAdmissionCapability(
        {
          runId,
          workerUid: 1001,
          workerPubKey: worker.publicKeyBase64Url,
          repositoryKind: 'admitted-fixture',
          fixtureKey: 'lodash-repo',
          expectedImageDigest: DIGEST,
          command: ['/usr/local/bin/node', 'proof.js'],
          limits: { timeoutMs: 10_000, maxMemoryMb: 128, cpuCores: 1, maxPids: 32, maxDiskMb: 64 },
          exp: now + 60_000,
          jti,
          nowMs: now,
        },
        cpPrivPem,
      );
      const res = verifyAdmissionCapability(tok, cpPubPem, now);
      if (!res.ok) throw new Error('expected valid');
      return store.acquireRun(res.claims, 1001, 60_000, now);
    };

    acquire('reconcile_adm', 'jti_reconcile_adm_0001');
    acquire('reconcile_cre', 'jti_reconcile_cre_0001');
    acquire('reconcile_run', 'jti_reconcile_run_0001');
    acquire('reconcile_stp', 'jti_reconcile_stp_0001');

    store.dispatchWorkerDockerOp({
      runId: 'reconcile_cre',
      brokerEpoch: 1,
      brokerGen: 1,
      peerUid: 1001,
      seq: 1,
      opId: 'op_cre_1',
      targetState: 'create_dispatched',
      opName: 'create',
      nowMs: now + 1,
    });
    store.dispatchWorkerDockerOp({
      runId: 'reconcile_run',
      brokerEpoch: 1,
      brokerGen: 1,
      peerUid: 1001,
      seq: 1,
      opId: 'op_run_1',
      targetState: 'create_dispatched',
      opName: 'create',
      nowMs: now + 1,
    });
    store.completeDockerOp({
      runId: 'reconcile_run',
      opId: 'op_run_1',
      nextState: 'running',
      nowMs: now + 2,
    });
    store.dispatchWorkerDockerOp({
      runId: 'reconcile_stp',
      brokerEpoch: 1,
      brokerGen: 1,
      peerUid: 1001,
      seq: 1,
      opId: 'op_stp_1',
      targetState: 'create_dispatched',
      opName: 'create',
      nowMs: now + 1,
    });
    store.completeDockerOp({
      runId: 'reconcile_stp',
      opId: 'op_stp_1',
      nextState: 'running',
      nowMs: now + 2,
    });
    store.dispatchWorkerDockerOp({
      runId: 'reconcile_stp',
      brokerEpoch: 1,
      brokerGen: 1,
      peerUid: 1001,
      seq: 2,
      opId: 'op_stp_2',
      targetState: 'stop_dispatched',
      opName: 'stop',
      nowMs: now + 3,
    });
    store.close();

    // Restart broker on same SQLite DB.
    const restarted = new RuntimeBrokerStore(dbPath);
    try {
      const report = restarted.startupBumpEpochAndReconcile(now + 100);
      expect(report.epoch).toBe(2);
      expect(report.interruptedAdmittedRunIds).toEqual(['reconcile_adm']);
      expect(report.quarantinedCreateRunIds).toEqual(['reconcile_cre']);
      expect(report.cleanupFailedRunIds).toEqual(['reconcile_stp']);
      expect(report.fencedRunningRunIds).toEqual(['reconcile_run']);

      expect(restarted.getRun('reconcile_adm')?.terminalOutcome).toBe('interrupted');
      expect(restarted.getRun('reconcile_cre')?.state).toBe('quarantined_create');
      expect(restarted.getRun('reconcile_cre')?.brokerGen).toBe(2);
      expect(restarted.getRun('reconcile_stp')?.state).toBe('cleanup_failed');
      expect(restarted.getRun('reconcile_run')?.brokerGen).toBe(2);

      // Old worker with epoch 1 or gen 1 is fenced.
      try {
        restarted.dispatchWorkerDockerOp({
          runId: 'reconcile_run',
          brokerEpoch: 1,
          brokerGen: 1,
          peerUid: 1001,
          seq: 2,
          opId: 'op_stale',
          targetState: 'stop_dispatched',
          opName: 'stop',
          nowMs: now + 110,
        });
        throw new Error('expected epoch stale');
      } catch (err) {
        expect((err as BrokerStoreRejectionError).code).toBe('EPOCH_STALE');
      }

      // Workspace cleanup forbidden for quarantined_create and cleanup_failed.
      expect(() => restarted.markWorkspaceCleaned('reconcile_cre')).toThrow();
      expect(() => restarted.markWorkspaceCleaned('reconcile_stp')).toThrow();

      // Operator retirement sets retired_unproven + daemonCreateUnproven, and still blocks workspace deletion.
      const retired = restarted.retireQuarantined('reconcile_cre', true, now + 120);
      expect(retired.state).toBe('retired_unproven');
      expect(retired.terminalOutcome).toBe('retired_unproven');
      expect(retired.daemonCreateUnproven).toBe(true);
      expect(() => restarted.markWorkspaceCleaned('reconcile_cre')).toThrow();
    } finally {
      restarted.close();
    }
  });

  test('detects split-brain epoch bump in SQLite before dispatch', () => {
    const { store } = makeDb();
    try {
      store.startupBumpEpochAndReconcile(1_000);
      const { cpPubPem, token, nowMs } = makeCap({ runId: 'splitbrk01', workerUid: 1001 });
      const v = verifyAdmissionCapability(token, cpPubPem, nowMs);
      if (!v.ok) throw new Error('expected valid');
      store.acquireRun(v.claims, 1001, 60_000, nowMs);

      // Simulate second broker bumping current_epoch in the shared WAL.
      expect(store.__testForceBumpEpoch(nowMs + 5)).toBe(2);

      expect(() =>
        store.dispatchWorkerDockerOp({
          runId: 'splitbrk01',
          brokerEpoch: 1,
          brokerGen: 1,
          peerUid: 1001,
          seq: 1,
          opId: 'op_should_halt',
          targetState: 'create_dispatched',
          opName: 'create',
          nowMs: nowMs + 10,
        }),
      ).toThrow(BrokerEpochSupersededError);
    } finally {
      store.close();
    }
  });

  test('rejects malformed RPC payloads and invalid terminal_outcome mutations via SQLite trigger', () => {
    expect(parseBrokerRpcRequest({ method: 'probe', expectedImageDigest: 'node:24' })).toMatchObject({
      ok: false,
      code: 'IMAGE_DIGEST_INVALID',
    });
    expect(parseBrokerRpcRequest({ method: 'acquire_run', extra: 1 })).toMatchObject({ ok: false });
    expect(
      parseBrokerRpcRequest({
        method: 'stop_and_cleanup',
        runId: 'trigtest01',
        brokerEpoch: 1,
        brokerGen: 1,
        seq: 1,
        opId: 'op_clean_01',
        workerSignature: 'sig_dummy',
        reason: 'completed',
        pendingOutcome: 'completed',
        exitCode: 0,
        outputs: [{ relativePath: '../escape.txt', workerSha256: 'ab'.repeat(32), byteLength: 4 }],
      }),
    ).toMatchObject({ ok: false, code: 'OUTPUT_REJECTED' });
    expect(
      parseBrokerRpcRequest({
        method: 'stop_and_cleanup',
        runId: 'trigtest01',
        brokerEpoch: 1,
        brokerGen: 1,
        seq: 1,
        opId: 'op_clean_02',
        workerSignature: 'sig_dummy',
        reason: 'completed',
        pendingOutcome: 'completed',
        exitCode: 0,
        outputs: [{ relativePath: 'out.txt', workerSha256: 'not_a_sha', byteLength: 4 }],
      }),
    ).toMatchObject({ ok: false, code: 'OUTPUT_REJECTED' });

    const { dbPath, store } = makeDb();
    store.startupBumpEpochAndReconcile(1_000);
    const { cpPubPem, token, nowMs } = makeCap({ runId: 'trigtest01', workerUid: 1001 });
    const v = verifyAdmissionCapability(token, cpPubPem, nowMs);
    if (!v.ok) throw new Error('expected valid');
    store.acquireRun(v.claims, 1001, 60_000, nowMs);
    store.failAdmittedPreCreate({
      runId: 'trigtest01',
      brokerEpoch: 1,
      brokerGen: 1,
      peerUid: 1001,
      seq: 1,
      opId: 'op_fail_pre',
      detail: 'test',
      nowMs: nowMs + 1,
    });
    store.close();

    const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: new (p: string) => { exec: (s: string) => void; close: () => void } };
    const rawDb = new DatabaseSync(dbPath);
    try {
      expect(() =>
        rawDb.exec("UPDATE runs SET terminal_outcome = 'completed' WHERE run_id = 'trigtest01'"),
      ).toThrow(/TERMINAL_OUTCOME_IMMUTABLE/);
    } finally {
      rawDb.close();
    }
  });

  test('isolates lease renewal sequence from lifecycle operations including create_dispatched', () => {
    const { store } = makeDb();
    try {
      store.startupBumpEpochAndReconcile(1_000);
      const { cpPubPem, token, nowMs } = makeCap({ runId: 'leaseseq01', workerUid: 1001 });
      const v = verifyAdmissionCapability(token, cpPubPem, nowMs);
      if (!v.ok) throw new Error('expected valid');
      store.acquireRun(v.claims, 1001, 60_000, nowMs);

      // Lifecycle seq=1 moves to create_dispatched.
      store.dispatchWorkerDockerOp({
        runId: 'leaseseq01',
        brokerEpoch: 1,
        brokerGen: 1,
        peerUid: 1001,
        seq: 1,
        opId: 'op_create_01',
        targetState: 'create_dispatched',
        opName: 'docker_create',
        nowMs: nowMs + 10,
      });

      // Lease channel starts at seq=1 concurrently during create_dispatched without colliding with lifecycle seq.
      const renewedDuringCreate = store.renewLease({
        runId: 'leaseseq01',
        brokerEpoch: 1,
        brokerGen: 1,
        peerUid: 1001,
        seq: 1,
        opId: 'op_lease_01',
        leaseTtlMs: 30_000,
        nowMs: nowMs + 20,
      });
      expect(renewedDuringCreate.kind).toBe('renewed');

      store.completeDockerOp({
        runId: 'leaseseq01',
        opId: 'op_create_01',
        nextState: 'running',
        cachedOpSeq: 1,
        cachedResultJson: JSON.stringify({ ok: true, method: 'create' }),
        nowMs: nowMs + 30,
      });

      // Renewing again at lease seq=2 does not interfere with lifecycle wait seq=2.
      store.renewLease({
        runId: 'leaseseq01',
        brokerEpoch: 1,
        brokerGen: 1,
        peerUid: 1001,
        seq: 2,
        opId: 'op_lease_02',
        leaseTtlMs: 30_000,
        nowMs: nowMs + 40,
      });
      const waitCheck = store.authorizeWaitRead({
        runId: 'leaseseq01',
        brokerEpoch: 1,
        brokerGen: 1,
        peerUid: 1001,
        seq: 2,
        nowMs: nowMs + 50,
      });
      expect(waitCheck.cachedResultJson).toBeNull();
    } finally {
      store.close();
    }
  });

  test('enforces full ownership checks and rejects completed outcome on admitted pre-create stop (MEDIUM-1)', () => {
    const { store } = makeDb();
    try {
      store.startupBumpEpochAndReconcile(1_000);
      const { cpPubPem, token, nowMs } = makeCap({ runId: 'preadmit01', workerUid: 1001 });
      const v = verifyAdmissionCapability(token, cpPubPem, nowMs);
      if (!v.ok) throw new Error('expected valid');
      store.acquireRun(v.claims, 1001, 5_000, nowMs);

      expect(() =>
        store.stopAdmittedPreCreate({
          runId: 'preadmit01',
          brokerEpoch: 1,
          brokerGen: 1,
          peerUid: 1002,
          seq: 1,
          opId: 'op_uid_mismatch',
          pendingOutcome: 'cancelled',
          detail: 'uid_mismatch',
          nowMs: nowMs + 10,
        }),
      ).toThrow(/Peer UID does not own/);

      expect(() =>
        store.stopAdmittedPreCreate({
          runId: 'preadmit01',
          brokerEpoch: 1,
          brokerGen: 2,
          peerUid: 1001,
          seq: 1,
          opId: 'op_stale_gen',
          pendingOutcome: 'cancelled',
          detail: 'stale_gen',
          nowMs: nowMs + 10,
        }),
      ).toThrow(/generation is stale/);

      expect(() =>
        store.stopAdmittedPreCreate({
          runId: 'preadmit01',
          brokerEpoch: 1,
          brokerGen: 1,
          peerUid: 1001,
          seq: 1,
          opId: 'op_expired',
          pendingOutcome: 'cancelled',
          detail: 'expired',
          nowMs: nowMs + 10_000,
        }),
      ).toThrow(/lease has expired/i);

      expect(() =>
        store.stopAdmittedPreCreate({
          runId: 'preadmit01',
          brokerEpoch: 1,
          brokerGen: 1,
          peerUid: 1001,
          seq: 1,
          opId: 'op_completed_early',
          pendingOutcome: 'completed',
          detail: 'completed_early',
          nowMs: nowMs + 10,
        }),
      ).toThrow(/without guest execution/);

      // Valid cancellation transitions cleanly and advances lastSeq so lower/replay seq fails.
      const res = store.stopAdmittedPreCreate({
        runId: 'preadmit01',
        brokerEpoch: 1,
        brokerGen: 1,
        peerUid: 1001,
        seq: 2,
        opId: 'op_valid_cancel',
        pendingOutcome: 'cancelled',
        detail: 'valid_cancel',
        nowMs: nowMs + 20,
      });
      expect(res.kind).toBe('transitioned');
      expect(store.getRun('preadmit01')?.state).toBe('interrupted');
      expect(store.getRun('preadmit01')?.lastSeq).toBe(2);
    } finally {
      store.close();
    }
  });
});
