#!/usr/bin/env node
/**
 * Stage 4.2 Core Multi-UID Linux Security Validation Runner (CI Core Scope Only).
 *
 * Covers:
 * - PRE-02, PRE-04
 * - LOWD-01A, LOWD-01B-1, LOWD-01B-2
 * - FS-01 .. FS-07
 * - DIR-01, DIR-02
 * - FD-01
 * - PEER-02, PEER-03, PEER-04A, PEER-04B
 *
 * Excludes rootless Docker, AppArmor profile installation, cgroup delegation,
 * systemd user services, and LIFE-01 / LIFE-02 (global epoch fencing) which
 * remain gated for dedicated Ubuntu VM validation.
 */

import assert from 'assert';
import { execFileSync, spawn, spawnSync } from 'child_process';
import fs from 'fs';
import { createRequire } from 'module';
import net from 'net';
import path from 'path';
import { pathToFileURL } from 'url';

const require = createRequire(import.meta.url);
const MAX_LINUX_PID = 4_194_304;
const TEST_DIGEST = `sha256:${'ab'.repeat(32)}`;
const BROKER_SUBID_OWNERS = new Set(['tpb-broker', '2101']);
const FORBIDDEN_SUBID_OWNERS = new Set(['tpb-worker-1', 'tpb-worker-2', 'tpb-rogue-member', 'tpb-outsider', '2201', '2202', '2299', '2298']);

export function assertSubordinateIdAllocations(text, kind = 'subid') {
  const targetNames = ['tpb-broker', 'tpb-worker-1', 'tpb-worker-2', 'tpb-rogue-member', 'tpb-outsider'];
  const brokerAllocations = [];
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(':');
    const owner = (parts[0] ?? '').trim();
    const isBroker = BROKER_SUBID_OWNERS.has(owner);
    const isForbidden = FORBIDDEN_SUBID_OWNERS.has(owner);
    if (!isBroker && !isForbidden) {
      if (targetNames.some((name) => line.includes(name))) {
        throw new Error(`Malformed ${kind} entry: ${line}`);
      }
      continue;
    }
    if (parts.length !== 3) {
      throw new Error(`Malformed ${kind} entry for ${owner}: ${line}`);
    }
    if (isForbidden) {
      throw new Error(`Unexpected ${kind} allocation for non-broker identity ${owner}: ${line}`);
    }
    if (!/^[0-9]+$/.test(parts[1]) || !/^[0-9]+$/.test(parts[2])) {
      throw new Error(`Malformed numeric ${kind} range for ${owner}: ${line}`);
    }
    const start = Number(parts[1]);
    const count = Number(parts[2]);
    if (owner !== 'tpb-broker' || start !== 300_000 || count !== 65_536) {
      throw new Error(`Unexpected ${kind} allocation for ${owner}: expected tpb-broker:300000:65536, got ${line}`);
    }
    brokerAllocations.push({ owner, start, count });
  }
  if (brokerAllocations.length !== 1) {
    throw new Error(`Expected exactly 1 ${kind} allocation for tpb-broker (300000:65536), found ${brokerAllocations.length}`);
  }
  return brokerAllocations[0];
}

export function parseLockedPid(text) {
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const match = /^LOCKED:([1-9][0-9]*)$/.exec(rawLine.trim());
    if (!match) continue;
    const pid = Number(match[1]);
    if (Number.isSafeInteger(pid) && pid > 1 && pid <= MAX_LINUX_PID) {
      return pid;
    }
    throw new Error(`Invalid reported lock-holder PID: ${rawLine}`);
  }
  return null;
}

export function isProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function waitForChildExit(child, timeoutMs = 10_000) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for child pid ${child.pid} exit`));
    }, timeoutMs);
    timer.unref?.();
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

export async function waitForPidGone(pid, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Process ${pid} still alive after ${timeoutMs}ms`);
}

export async function terminateProcessAndWait({
  targetPid,
  wrapperChild,
  signal = 'SIGTERM',
  timeoutMs = 10_000,
  requireCleanExit = true,
}) {
  if (!Number.isSafeInteger(targetPid) || targetPid <= 1) {
    throw new Error(`Invalid targetPid for termination: ${targetPid}`);
  }
  try {
    process.kill(targetPid, signal);
  } catch (err) {
    if (err?.code !== 'ESRCH') throw err;
  }

  let shutdownFailure = null;
  try {
    await waitForPidGone(targetPid, timeoutMs);
    const exited = await waitForChildExit(wrapperChild, timeoutMs);
    if (requireCleanExit && exited.code !== 0) {
      shutdownFailure = new Error(`Target process exited uncleanly: code=${exited.code}, signal=${exited.signal}`);
    }
  } catch (err) {
    shutdownFailure = err instanceof Error ? err : new Error(String(err));
    try { process.kill(targetPid, 'SIGKILL'); } catch {}
    try { wrapperChild.kill('SIGKILL'); } catch {}
    await waitForPidGone(targetPid, 3_000).catch(() => undefined);
    await waitForChildExit(wrapperChild, 3_000).catch(() => undefined);
  }

  if (shutdownFailure) {
    throw shutdownFailure;
  }
  if (isProcessAlive(targetPid)) {
    throw new Error(`Orphan process ${targetPid} remained alive after teardown`);
  }
}

export function sendJsonRpcOverSocket(netMod, target, requestObj, timeoutMs = 10_000) {
  const payload = typeof requestObj === 'string' ? requestObj : JSON.stringify(requestObj);
  return new Promise((resolve) => {
    let settled = false;
    let buf = '';
    let client;
    const done = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { client?.destroy(); } catch {}
      resolve(result);
    };
    const timer = setTimeout(() => {
      done({ __connectError: 'ETIMEDOUT' });
    }, timeoutMs);
    timer.unref?.();

    const tryConsumeLine = () => {
      const nl = buf.indexOf('\n');
      if (nl < 0) return false;
      const line = buf.slice(0, nl).trim();
      if (!line) return false;
      try {
        done(JSON.parse(line));
      } catch (parseErr) {
        done({
          __protocolError: 'MALFORMED_JSON',
          raw: line,
          message: parseErr instanceof Error ? parseErr.message : String(parseErr),
        });
      }
      return true;
    };

    client = netMod.connect(target, () => {
      if (settled || client.destroyed || !client.writable) return;
      client.write(`${payload}\n`, (writeErr) => {
        if (writeErr && !settled && !tryConsumeLine()) {
          setImmediate(() => {
            if (!settled && !tryConsumeLine()) {
              done({ __connectError: writeErr.code || writeErr.message });
            }
          });
        }
      });
    });

    client.on('data', (chunk) => {
      if (settled) return;
      buf += chunk.toString('utf8');
      tryConsumeLine();
    });

    client.on('end', () => {
      if (settled) return;
      if (!tryConsumeLine() && buf.trim().length > 0) {
        try {
          done(JSON.parse(buf.trim()));
        } catch (parseErr) {
          done({
            __protocolError: 'MALFORMED_JSON',
            raw: buf.trim(),
            message: parseErr instanceof Error ? parseErr.message : String(parseErr),
          });
        }
      }
    });

    client.on('error', (err) => {
      if (settled) return;
      if (tryConsumeLine()) return;
      setImmediate(() => {
        if (settled) return;
        if (tryConsumeLine()) return;
        done({ __connectError: err.code || err.message });
      });
    });

    client.on('close', (hadError) => {
      if (settled) return;
      if (tryConsumeLine()) return;
      if (buf.trim().length > 0) {
        try {
          done(JSON.parse(buf.trim()));
          return;
        } catch {
          // handled below
        }
      }
      if (!hadError) {
        done({ __connectError: 'BROKER_CLOSED_EMPTY' });
      }
    });
  });
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    const val = argv[i + 1];
    if (!key?.startsWith('--') || !val) {
      throw new Error(`Invalid argument pair at index ${i}`);
    }
    out[key.slice(2)] = val;
  }
  return out;
}

function findSingleNodePidForUser(uid, matchPattern) {
  const args = matchPattern ? ['-u', String(uid), '-f', matchPattern] : ['-u', String(uid), '-x', 'node'];
  const raw = execFileSync('pgrep', args, { encoding: 'utf8' }).trim();
  const pids = raw.split(/\s+/).filter(Boolean).map(Number);
  assert.strictEqual(pids.length, 1, `Expected exactly 1 node PID for uid=${uid}, got: ${JSON.stringify(pids)}`);
  const pid = pids[0];
  assert.ok(Number.isSafeInteger(pid) && pid > 1 && pid <= MAX_LINUX_PID, `Invalid PID: ${pid}`);
  return pid;
}

function runAsUser(runtimeRoot, username, jsCode, envVars = {}) {
  const cleanEnv = [
    `PATH=${process.env.PATH ?? '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'}`,
    `NODE_PATH=${path.join(runtimeRoot, 'node_modules')}`,
  ];
  for (const [k, v] of Object.entries(envVars)) {
    cleanEnv.push(`${k}=${v}`);
  }
  const res = spawnSync('runuser', ['-u', username, '--', 'env', '-i', ...cleanEnv, process.execPath, '-e', jsCode], {
    encoding: 'utf8',
    timeout: 15_000,
  });
  return {
    status: res.status,
    stdout: (res.stdout ?? '').trim(),
    stderr: (res.stderr ?? '').trim(),
  };
}

function spawnAsUser(runtimeRoot, username, execArgs, envVars = {}) {
  const cleanEnv = [
    `PATH=${process.env.PATH ?? '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'}`,
    `NODE_PATH=${path.join(runtimeRoot, 'node_modules')}`,
  ];
  for (const [k, v] of Object.entries(envVars)) {
    cleanEnv.push(`${k}=${v}`);
  }
  return spawn('runuser', ['-u', username, '--', 'env', '-i', ...cleanEnv, process.execPath, ...execArgs], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function sendJsonRpc(runtimeRoot, username, socketPath, requestObj) {
  const payload = JSON.stringify(requestObj);
  const runnerSnippet = `
    const net = require('net');
    const send = ${sendJsonRpcOverSocket.toString()};
    send(net, ${JSON.stringify(socketPath)}, ${JSON.stringify(payload)}, 10000).then((res) => {
      process.stdout.write(JSON.stringify(res) + '\\n');
      process.exit(0);
    });
  `;
  const res = runAsUser(runtimeRoot, username, runnerSnippet);
  assert.strictEqual(res.status, 0, `RPC helper failed for ${username}: ${res.stderr || res.stdout}`);
  const lines = res.stdout.split(/\r?\n/).filter(Boolean);
  assert.strictEqual(lines.length, 1, `Expected single JSON line for ${username}, got ${lines.length}: ${res.stdout}`);
  return JSON.parse(lines[0]);
}

async function runCoreSuite(cliArgs) {
  const RUNTIME_ROOT = path.resolve(cliArgs['runtime-root'] ?? '/opt/tpb/stage4-2');
  const STATE_DIR = path.resolve(cliArgs['state-dir'] ?? '/var/lib/tpb/state');
  const SOCKET_DIR = path.resolve(cliArgs['socket-dir'] ?? '/run/tpb/sock');
  const KEYS_ROOT = path.resolve(cliArgs['keys-root'] ?? '/var/lib/tpb');
  const REPORT_DIR = path.resolve(cliArgs['report-dir'] ?? '/tmp/stage4-2-evidence');

  const NODE_BIN = process.execPath;
  const SANDBOX_DIST = path.join(RUNTIME_ROOT, 'dist', 'sandbox');

  const auth = require(path.join(SANDBOX_DIST, 'oci-broker-auth.js'));
  const fsMod = require(path.join(SANDBOX_DIST, 'oci-state-filesystem.js'));
  const policy = require(path.join(SANDBOX_DIST, 'oci-guest-policy.js'));
  const brokerMod = require(path.join(SANDBOX_DIST, 'oci-runtime-broker.js'));
  const providerAdapter = require(path.join(SANDBOX_DIST, 'provider-adapter.js'));
  const isolationContract = require(path.join(SANDBOX_DIST, 'isolation-contract.js'));
  const fsExt = require(path.join(RUNTIME_ROOT, 'node_modules', 'fs-ext-extra-prebuilt'));

  const results = [];
  function record(id, ok, detail) {
    results.push({ id, ok, detail });
    if (!ok) throw new Error(`[FAIL] ${id}: ${JSON.stringify(detail)}`);
    process.stdout.write(`[PASS] ${id}: ${JSON.stringify(detail)}\n`);
  }

  // PRE-02
  assert.strictEqual(process.platform, 'linux');
  assert.strictEqual(process.arch, 'x64');
  assert.ok(fs.readFileSync('/etc/os-release', 'utf8').includes('24.04'), 'Expected Ubuntu 24.04');
  assert.ok(fs.existsSync('/sys/fs/cgroup/cgroup.controllers'), 'Expected cgroup v2');
  const appArmorEnabled = fs.readFileSync('/sys/module/apparmor/parameters/enabled', 'utf8').trim();
  assert.strictEqual(appArmorEnabled, 'Y');
  const pyVer = execFileSync('python3', ['--version'], { encoding: 'utf8' }).trim();
  assert.strictEqual(process.versions.modules, '127');
  assert.deepStrictEqual(fsMod.assertOciStateFilesystem(STATE_DIR), { filesystem: 'ext4' });
  record('PRE-02', true, { os: 'ubuntu-24.04', arch: process.arch, abi: process.versions.modules, pyVer, appArmorEnabled, stateFs: 'ext4' });

  // PRE-04
  const idBroker = execFileSync('id', ['tpb-broker'], { encoding: 'utf8' }).trim();
  const idW1 = execFileSync('id', ['tpb-worker-1'], { encoding: 'utf8' }).trim();
  const idW2 = execFileSync('id', ['tpb-worker-2'], { encoding: 'utf8' }).trim();
  const idRogue = execFileSync('id', ['tpb-rogue-member'], { encoding: 'utf8' }).trim();
  const idOutsider = execFileSync('id', ['tpb-outsider'], { encoding: 'utf8' }).trim();
  assert.ok(!idBroker.includes('2100(tpb-workers)'));
  assert.ok(idW1.includes('2100(tpb-workers)'));
  assert.ok(idW2.includes('2100(tpb-workers)'));
  assert.ok(idRogue.includes('2100(tpb-workers)'));
  assert.ok(!idOutsider.includes('2100(tpb-workers)'));
  const subuid = fs.readFileSync('/etc/subuid', 'utf8');
  const subgid = fs.readFileSync('/etc/subgid', 'utf8');
  const brokerSubuid = assertSubordinateIdAllocations(subuid, 'subuid');
  const brokerSubgid = assertSubordinateIdAllocations(subgid, 'subgid');
  // GitHub-hosted runners export AZURE_EXTENSION_DIR (the az-cli extensions
  // directory). It is a path, not a secret, but the provider-prefix rule in
  // isControlPlaneSecretName matches it, so exempt exactly that name and keep
  // failing on any other secret-shaped variable in the suite environment.
  const RUNNER_BENIGN_ENV = new Set(['AZURE_EXTENSION_DIR']);
  const ambientSecretNames = policy
    .controlPlaneSecretNames(process.env)
    .filter((key) => !RUNNER_BENIGN_ENV.has(key));
  assert.deepStrictEqual(ambientSecretNames, [], `Unexpected secret-shaped environment variables: ${ambientSecretNames.join(',')}`);
  assert.strictEqual(providerAdapter.isQualifiedIsolationActive(), false);
  assert.strictEqual(isolationContract.RECORDED_IMAGE_DIGEST, null);
  record('PRE-04', true, {
    identitiesVerified: 5,
    groupGid: 2100,
    brokerSubuid,
    brokerSubgid,
    runnerEnvExempt: Object.keys(process.env).filter((key) => RUNNER_BENIGN_ENV.has(key)),
    qualifiedIsolation: false,
    recordedImageDigest: null,
  });

  // LOWD-01A
  fsExt.useNativeModule('prebuilt');
  assert.strictEqual(fsExt.getNativeModuleSource(), 'prebuilt');
  assert.strictEqual(process.versions.modules, '127');
  record('LOWD-01A', true, { nativeSource: fsExt.getNativeModuleSource(), abi: process.versions.modules });

  // LOWD-01B-1
  const probeLock = path.join(STATE_DIR, 'lowd-single.lock');
  const singleRes = runAsUser(RUNTIME_ROOT, 'tpb-broker', `
    const assert = require('assert');
    const fs = require('fs');
    const lockMod = require('${path.join(SANDBOX_DIST, 'oci-kernel-lock.js')}');
    assert.throws(() => lockMod.acquireOciRecordLock('${probeLock}', 10));
    const held = lockMod.acquireOciRecordLock('${probeLock}', 0);
    assert.strictEqual(held.matches(), true);
    fs.unlinkSync('${probeLock}');
    fs.writeFileSync('${probeLock}', 'replaced');
    assert.strictEqual(held.matches(), false);
    held.release();
    assert.strictEqual(fs.existsSync('${probeLock}'), true);
    console.log('SINGLE_OK');
  `);
  assert.strictEqual(singleRes.status, 0, singleRes.stderr || singleRes.stdout);
  assert.strictEqual(singleRes.stdout, 'SINGLE_OK');
  record('LOWD-01B-1', true, { outcome: 'SINGLE_OK' });

  // LOWD-01B-2: child reports its real Node process.pid; SIGKILL targets that Node PID directly.
  const crossLock = path.join(STATE_DIR, 'lowd-cross.lock');
  const holder = spawnAsUser(RUNTIME_ROOT, 'tpb-broker', ['-e', `
    const lockMod = require('${path.join(SANDBOX_DIST, 'oci-kernel-lock.js')}');
    const held = lockMod.acquireOciRecordLock('${crossLock}', 0);
    process.stdout.write('LOCKED:' + process.pid + '\\n');
    setTimeout(() => held.release(), 30000);
  `]);
  let holderNodePid = null;
  try {
    holderNodePid = await new Promise((resolve, reject) => {
      let buf = '';
      let err = '';
      const t = setTimeout(() => reject(new Error(`holder timeout: ${err || buf}`)), 10_000);
      holder.stdout.on('data', (c) => {
        buf += c.toString('utf8');
        try {
          const parsed = parseLockedPid(buf);
          if (parsed !== null) {
            clearTimeout(t);
            resolve(parsed);
          }
        } catch (parseErr) {
          clearTimeout(t);
          reject(parseErr);
        }
      });
      holder.stderr.on('data', (c) => { err += c.toString('utf8'); });
      holder.once('exit', (code) => {
        clearTimeout(t);
        reject(new Error(`holder exited early (${code}): ${err || buf}`));
      });
    });
    assert.notStrictEqual(holderNodePid, holder.pid, 'Expected child Node PID distinct from runuser wrapper PID');

    const busy = runAsUser(RUNTIME_ROOT, 'tpb-broker', `
      const lockMod = require('${path.join(SANDBOX_DIST, 'oci-kernel-lock.js')}');
      try {
        lockMod.acquireOciRecordLock('${crossLock}', 0);
        process.exit(1);
      } catch (e) {
        if (e && e.code === 'EWOULDBLOCK') {
          console.log('BUSY_EWOULDBLOCK');
          process.exit(0);
        }
        console.error(e);
        process.exit(2);
      }
    `);
    assert.strictEqual(busy.status, 0, busy.stderr);
    assert.strictEqual(busy.stdout, 'BUSY_EWOULDBLOCK');

    await terminateProcessAndWait({
      targetPid: holderNodePid,
      wrapperChild: holder,
      signal: 'SIGKILL',
      timeoutMs: 10_000,
      requireCleanExit: false,
    });
    assert.strictEqual(isProcessAlive(holderNodePid), false, 'Lock-holder Node PID must not linger');
    assert.strictEqual(isProcessAlive(holder.pid), false, 'runuser wrapper PID must not linger');

    const reacquire = runAsUser(RUNTIME_ROOT, 'tpb-broker', `
      const assert = require('assert');
      const fs = require('fs');
      const lockMod = require('${path.join(SANDBOX_DIST, 'oci-kernel-lock.js')}');
      const held = lockMod.acquireOciRecordLock('${crossLock}', 0);
      assert.strictEqual(held.matches(), true);
      held.release();
      assert.strictEqual(fs.existsSync('${crossLock}'), true);
      console.log('REACQUIRED_AFTER_SIGKILL');
    `);
    assert.strictEqual(reacquire.status, 0, reacquire.stderr);
    assert.strictEqual(reacquire.stdout, 'REACQUIRED_AFTER_SIGKILL');
    record('LOWD-01B-2', true, {
      wrapperPid: holder.pid,
      holderNodePid,
      contended: 'BUSY_EWOULDBLOCK',
      postSigkill: 'REACQUIRED_AFTER_SIGKILL',
    });
  } finally {
    if (holderNodePid && isProcessAlive(holderNodePid)) {
      try { process.kill(holderNodePid, 'SIGKILL'); } catch {}
    }
    if (holder.exitCode === null && holder.signalCode === null) {
      try { holder.kill('SIGKILL'); } catch {}
    }
  }

  // Write ephemeral test-only keys (cp private key stays strictly in memory here).
  const cp = auth.generateEd25519KeyPair();
  const w1 = auth.generateEd25519KeyPair();
  const w2 = auth.generateEd25519KeyPair();
  const cpPubPath = path.join(KEYS_ROOT, 'keys', 'cp_pub.pem');
  fs.writeFileSync(cpPubPath, auth.publicKeyPemFromBase64Url(cp.publicKeyBase64Url), { mode: 0o644 });

  const w1Dir = path.join(KEYS_ROOT, 'worker-keys', 'w1');
  const w2Dir = path.join(KEYS_ROOT, 'worker-keys', 'w2');
  fs.mkdirSync(w1Dir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(w2Dir, { recursive: true, mode: 0o700 });
  fs.chownSync(w1Dir, 2201, 2201);
  fs.chownSync(w2Dir, 2202, 2202);
  fs.chmodSync(w1Dir, 0o700);
  fs.chmodSync(w2Dir, 0o700);

  const w1KeyPath = path.join(w1Dir, 'id_ed25519');
  const w2KeyPath = path.join(w2Dir, 'id_ed25519');
  fs.writeFileSync(w1KeyPath, w1.privateKeyPem, { mode: 0o400 });
  fs.writeFileSync(w2KeyPath, w2.privateKeyPem, { mode: 0o400 });
  fs.chownSync(w1KeyPath, 2201, 2201);
  fs.chownSync(w2KeyPath, 2202, 2202);
  fs.chmodSync(w1KeyPath, 0o400);
  fs.chmodSync(w2KeyPath, 0o400);
  const keys = { cp, w1, w2, cpPubPath, w1KeyPath, w2KeyPath };

  // DIR-01 & DIR-02
  const dirBase = path.join(STATE_DIR, 'dir-neg');
  fs.mkdirSync(dirBase, { recursive: true, mode: 0o700 });
  fs.chownSync(dirBase, 2101, 2101);
  const missingDir = path.join(dirBase, 'missing-sock-dir');
  const badModeDir = path.join(dirBase, 'bad-mode-dir');
  fs.mkdirSync(badModeDir, { mode: 0o2750 });
  fs.chownSync(badModeDir, 2101, 2100);
  fs.chmodSync(badModeDir, 0o2750);
  const symDir = path.join(dirBase, 'sym-sock-dir');
  fs.symlinkSync(badModeDir, symDir);
  assert.throws(() => brokerMod.validateSocketGroupGidNumber(0), /ROOT_SOCKET_GID_FORBIDDEN/);

  const dir01Res = runAsUser(RUNTIME_ROOT, 'tpb-broker', `
    const assert = require('assert');
    const fs = require('fs');
    const { RuntimeBrokerServer } = require('${path.join(SANDBOX_DIST, 'oci-runtime-broker.js')}');
    const { FakeOciRuntime } = require('${path.join(SANDBOX_DIST, 'oci-runtime.js')}');
    const cpPem = fs.readFileSync('${cpPubPath}', 'utf8');
    (async () => {
      for (const [label, sdir] of [['missing', '${missingDir}'], ['mode2750', '${badModeDir}'], ['symlink', '${symDir}']]) {
        const b = new RuntimeBrokerServer({
          stateDir: '${path.join(dirBase, 's1')}',
          socketPath: sdir + '/broker.sock',
          runtime: new FakeOciRuntime({ imageDigest: '${TEST_DIGEST}' }),
          controlPlanePublicKeyPem: cpPem,
          allowedWorkerUids: [2201],
          socketGroupGid: 2100,
          sweeperIntervalMs: 0,
        });
        let threw = null;
        try { await b.start(); } catch (e) { threw = e.message; }
        assert.ok(threw, 'Expected failure for ' + label);
        if (label === 'missing') {
          assert.ok(threw.includes('BROKER_SOCKET_DIR_MISSING'), threw);
          assert.strictEqual(fs.existsSync('${missingDir}'), false);
        }
      }
      console.log('DIR01_OK');
    })().catch((e) => { console.error(e); process.exit(1); });
  `);
  assert.strictEqual(dir01Res.status, 0, dir01Res.stderr);
  assert.strictEqual(dir01Res.stdout, 'DIR01_OK');
  record('DIR-01', true, { refused: ['missing', 'mode2750', 'symlink', 'gid0'] });

  const okSockDir = path.join(dirBase, 'ok-sock-dir');
  fs.mkdirSync(okSockDir, { mode: 0o2710 });
  fs.chownSync(okSockDir, 2101, 2100);
  fs.chmodSync(okSockDir, 0o2710);
  const danglingSock = path.join(okSockDir, 'dangling.sock');
  fs.symlinkSync('/nonexistent/target', danglingSock);
  const regFileSock = path.join(okSockDir, 'regular.sock');
  fs.writeFileSync(regFileSock, 'preserve-me');

  const dir02Res = runAsUser(RUNTIME_ROOT, 'tpb-broker', `
    const assert = require('assert');
    const fs = require('fs');
    const { RuntimeBrokerServer } = require('${path.join(SANDBOX_DIST, 'oci-runtime-broker.js')}');
    const { FakeOciRuntime } = require('${path.join(SANDBOX_DIST, 'oci-runtime.js')}');
    const cpPem = fs.readFileSync('${cpPubPath}', 'utf8');
    (async () => {
      const b1 = new RuntimeBrokerServer({
        stateDir: '${path.join(dirBase, 's2')}',
        socketPath: '${danglingSock}',
        runtime: new FakeOciRuntime({ imageDigest: '${TEST_DIGEST}' }),
        controlPlanePublicKeyPem: cpPem,
        allowedWorkerUids: [2201],
        socketGroupGid: 2100,
        sweeperIntervalMs: 0,
      });
      await assert.rejects(() => b1.start(), /BROKER_SOCKET_SYMLINK_FORBIDDEN/);
      assert.strictEqual(fs.lstatSync('${danglingSock}').isSymbolicLink(), true);

      const b2 = new RuntimeBrokerServer({
        stateDir: '${path.join(dirBase, 's3')}',
        socketPath: '${regFileSock}',
        runtime: new FakeOciRuntime({ imageDigest: '${TEST_DIGEST}' }),
        controlPlanePublicKeyPem: cpPem,
        allowedWorkerUids: [2201],
        socketGroupGid: 2100,
        sweeperIntervalMs: 0,
      });
      await assert.rejects(() => b2.start(), /BROKER_SOCKET_PATH_UNEXPECTED/);
      assert.strictEqual(fs.readFileSync('${regFileSock}', 'utf8'), 'preserve-me');
      console.log('DIR02_OK');
    })().catch((e) => { console.error(e); process.exit(1); });
  `);
  assert.strictEqual(dir02Res.status, 0, dir02Res.stderr);
  assert.strictEqual(dir02Res.stdout, 'DIR02_OK');
  record('DIR-02', true, { symlinkPreserved: true, regularFilePreserved: true });

  // Live broker under tpb-broker (UID 2101) with explicit Node PID tracking & clean teardown.
  const socketPath = path.join(SOCKET_DIR, 'broker.sock');
  const brokerChild = spawnAsUser(
    RUNTIME_ROOT,
    'tpb-broker',
    [path.join(SANDBOX_DIST, 'oci-runtime-broker-main.js'), 'serve', STATE_DIR, socketPath, cpPubPath],
    { TPB_BROKER_ALLOWED_WORKER_UIDS: '2201,2202', TPB_BROKER_SOCKET_GID: '2100' },
  );
  const readyLine = await new Promise((resolve, reject) => {
    let out = '';
    let err = '';
    const timer = setTimeout(() => reject(new Error(`Broker startup timeout: ${err || out}`)), 15_000);
    brokerChild.stdout.on('data', (c) => {
      out += c.toString('utf8');
      const nl = out.indexOf('\n');
      if (nl >= 0) {
        clearTimeout(timer);
        resolve(out.slice(0, nl));
      }
    });
    brokerChild.stderr.on('data', (c) => { err += c.toString('utf8'); });
    brokerChild.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Broker exited prematurely (${code}): ${err || out}`));
    });
  });
  const ready = JSON.parse(readyLine);
  assert.strictEqual(ready.status, 'listening');
  assert.strictEqual(ready.cooperativeSameUidMode, false);
  const brokerNodePid = findSingleNodePidForUser(2101, 'oci-runtime-broker-main.js');
  assert.notStrictEqual(brokerNodePid, brokerChild.pid);

  try {
    // FS-01 .. FS-07
    const fs01 = sendJsonRpc(RUNTIME_ROOT, 'tpb-outsider', socketPath, { method: 'probe', expectedImageDigest: TEST_DIGEST });
    assert.strictEqual(fs01.__connectError, 'EACCES');
    record('FS-01', true, fs01);

    for (const user of ['tpb-worker-1', 'tpb-worker-2', 'tpb-rogue-member']) {
      const r = runAsUser(RUNTIME_ROOT, user, `
        const assert = require('assert');
        const fs = require('fs');
        assert.throws(() => fs.readdirSync('${SOCKET_DIR}'), /EACCES/);
        assert.throws(() => fs.unlinkSync('${socketPath}'), /EACCES/);
        console.log('FS02_OK');
      `);
      assert.strictEqual(r.status, 0, r.stderr);
    }
    record('FS-02', true, { blockedUsers: ['tpb-worker-1', 'tpb-worker-2', 'tpb-rogue-member'] });

    for (const user of ['tpb-worker-1', 'tpb-worker-2', 'tpb-rogue-member', 'tpb-outsider']) {
      const r = runAsUser(RUNTIME_ROOT, user, `
        const assert = require('assert');
        const fs = require('fs');
        assert.throws(() => fs.readdirSync('${STATE_DIR}'), /EACCES/);
        assert.throws(() => fs.readFileSync('${path.join(STATE_DIR, 'broker.sqlite')}'), /EACCES/);
        console.log('FS03_OK');
      `);
      assert.strictEqual(r.status, 0, r.stderr);
    }
    record('FS-03', true, { stateDirProtected: true });

    const workerEntry = path.join(SANDBOX_DIST, 'oci-worker-main.js');
    const dockerHostRefusal = spawnSync(
      'runuser',
      ['-u', 'tpb-worker-1', '--', 'env', '-i', `PATH=${process.env.PATH}`, 'DOCKER_HOST=unix:///run/user/2101/docker.sock', NODE_BIN, workerEntry, 'probe', socketPath],
      { encoding: 'utf8' },
    );
    assert.strictEqual(dockerHostRefusal.status, 2);
    const secretRefusal = spawnSync(
      'runuser',
      ['-u', 'tpb-worker-1', '--', 'env', '-i', `PATH=${process.env.PATH}`, 'GITHUB_TOKEN=dummy_refusal_test', NODE_BIN, workerEntry, 'probe', socketPath],
      { encoding: 'utf8' },
    );
    assert.strictEqual(secretRefusal.status, 2);
    record('FS-04', true, { dockerHostExit: 2, secretNameExit: 2 });

    for (const user of ['tpb-worker-2', 'tpb-rogue-member', 'tpb-outsider', 'tpb-broker']) {
      const r = runAsUser(RUNTIME_ROOT, user, `
        const assert = require('assert');
        const fs = require('fs');
        assert.throws(() => fs.readFileSync('${w1KeyPath}'), /EACCES/);
        console.log('FS05_OK');
      `);
      assert.strictEqual(r.status, 0, r.stderr);
    }
    record('FS-05', true, { w1KeyConfidentiality: true });

    const keyFixDir = path.join(KEYS_ROOT, 'worker-keys', 'w1', 'neg');
    fs.mkdirSync(keyFixDir, { recursive: true, mode: 0o700 });
    fs.chownSync(keyFixDir, 2201, 2201);
    const broadKey = path.join(keyFixDir, 'broad.pem');
    fs.copyFileSync(w1KeyPath, broadKey);
    fs.chownSync(broadKey, 2201, 2201);
    fs.chmodSync(broadKey, 0o440);
    const symKey = path.join(keyFixDir, 'sym.pem');
    fs.symlinkSync(w1KeyPath, symKey);
    const wrongOwnerKey = path.join(keyFixDir, 'wrong-owner.pem');
    fs.copyFileSync(w1KeyPath, wrongOwnerKey);
    fs.chownSync(wrongOwnerKey, 2202, 2202);
    // World-readable so the open succeeds and the loader's ownership check is the refusal;
    // 0400 would be denied by the kernel first and surface as WORKER_KEY_OPEN_FAILED.
    fs.chmodSync(wrongOwnerKey, 0o444);
    const symDir = path.join(keyFixDir, 'symdir');
    fs.symlinkSync(path.join(KEYS_ROOT, 'worker-keys', 'w1'), symDir);

    const fs06 = runAsUser(RUNTIME_ROOT, 'tpb-worker-1', `
      const assert = require('assert');
      const auth = require('${path.join(SANDBOX_DIST, 'oci-broker-auth.js')}');
      const bad = [
        ['${broadKey}', 'WORKER_KEY_PERMISSIONS_TOO_BROAD'],
        ['${wrongOwnerKey}', 'WORKER_KEY_OWNER_MISMATCH'],
        ['${symKey}', 'WORKER_KEY_SYMLINK_FORBIDDEN'],
        ['${path.join(symDir, 'id_ed25519')}', 'WORKER_KEY_SYMLINK_FORBIDDEN'],
      ];
      for (const [p, expected] of bad) {
        let code = null;
        try { auth.loadWorkerEd25519KeyPair(p); } catch (e) { code = e.code; }
        assert.strictEqual(code, expected, 'Mismatch for ' + p + ': got ' + code);
      }
      console.log('FS06_OK');
    `);
    assert.strictEqual(fs06.status, 0, fs06.stderr || fs06.stdout);
    record('FS-06', true, { rejected: ['broad', 'wrong-owner', 'sym-file', 'sym-parent'] });

    assert.throws(() => fsMod.assertOciStateFilesystem('/dev/shm/tpb-stage4-2'), /unsupported/);
    assert.throws(() => fsMod.assertOciStateFilesystem('/mnt/tpb-stage4-2'), /unsupported/);
    record('FS-07', true, { rejectedNonExt4: ['/dev/shm', '/mnt'] });

    // FD-01
    const beforeBrokerFds = fs.readdirSync(`/proc/${brokerNodePid}/fd`).length;
    const workerLoop = runAsUser(RUNTIME_ROOT, 'tpb-worker-1', `
      const assert = require('assert');
      const fs = require('fs');
      const auth = require('${path.join(SANDBOX_DIST, 'oci-broker-auth.js')}');
      const before = fs.readdirSync('/proc/self/fd').length;
      for (let i = 0; i < 50; i += 1) {
        try { auth.loadWorkerEd25519KeyPair('${broadKey}'); } catch {}
      }
      const after = fs.readdirSync('/proc/self/fd').length;
      assert.ok(after <= before, 'Worker FD leaked: ' + before + ' -> ' + after);
      console.log(JSON.stringify({ before, after }));
    `);
    assert.strictEqual(workerLoop.status, 0, workerLoop.stderr);
    for (let i = 0; i < 40; i += 1) {
      const r = sendJsonRpc(RUNTIME_ROOT, 'tpb-rogue-member', socketPath, { method: 'probe', expectedImageDigest: TEST_DIGEST });
      assert.strictEqual(r.code, 'UNAUTHORIZED_UID');
    }
    // Rejected connections are closed asynchronously, so poll briefly for the broker's fd table to settle
    // instead of sampling it once the moment the last probe returns.
    const FD_SETTLE_ATTEMPTS = 20;
    const FD_SETTLE_INTERVAL_MS = 50;
    let afterBrokerFds = fs.readdirSync(`/proc/${brokerNodePid}/fd`).length;
    let fdSettlePolls = 0;
    while (afterBrokerFds > beforeBrokerFds + 2 && fdSettlePolls < FD_SETTLE_ATTEMPTS) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, FD_SETTLE_INTERVAL_MS);
      afterBrokerFds = fs.readdirSync(`/proc/${brokerNodePid}/fd`).length;
      fdSettlePolls += 1;
    }
    assert.ok(afterBrokerFds <= beforeBrokerFds + 2, `Broker FD leak suspected: ${beforeBrokerFds} -> ${afterBrokerFds} after ${fdSettlePolls} settle polls`);
    record('FD-01', true, { workerFds: JSON.parse(workerLoop.stdout), brokerFds: { before: beforeBrokerFds, after: afterBrokerFds, settlePolls: fdSettlePolls } });

    // PEER-02, PEER-03, PEER-04A, PEER-04B
    const rogue = sendJsonRpc(RUNTIME_ROOT, 'tpb-rogue-member', socketPath, { method: 'probe', expectedImageDigest: TEST_DIGEST });
    assert.strictEqual(rogue.ok, false);
    assert.strictEqual(rogue.code, 'UNAUTHORIZED_UID');
    record('PEER-02', true, { rogueUid: 2299, code: rogue.code });

    assert.throws(() => brokerMod.parseAllowedWorkerUidsStrict(undefined, 2101, false));
    assert.throws(() => brokerMod.parseAllowedWorkerUidsStrict('0', 2101, false));
    assert.throws(() => brokerMod.parseAllowedWorkerUidsStrict('2101', 2101, false));
    const sameUid = sendJsonRpc(RUNTIME_ROOT, 'tpb-broker', socketPath, { method: 'probe', expectedImageDigest: TEST_DIGEST });
    assert.strictEqual(sameUid.ok, false);
    assert.strictEqual(sameUid.code, 'SAME_UID_FORBIDDEN');
    record('PEER-03', true, { brokerUid: 2101, code: sameUid.code });

    const stolenCapForW1 = auth.mintAdmissionCapability(
      {
        runId: 'cipeer04a_stolen',
        workerUid: 2201,
        workerPubKey: keys.w1.publicKeyBase64Url,
        repositoryKind: 'admitted-fixture',
        fixtureKey: 'lodash-repo',
        expectedImageDigest: TEST_DIGEST,
        command: ['/usr/local/bin/node', '--version'],
        limits: { timeoutMs: 10_000, maxMemoryMb: 128, cpuCores: 1, maxPids: 32, maxDiskMb: 64 },
      },
      keys.cp.privateKeyPem,
    );
    const ts1 = Date.now();
    const res4aSig = sendJsonRpc(RUNTIME_ROOT, 'tpb-worker-2', socketPath, {
      method: 'acquire_run',
      capabilityToken: stolenCapForW1,
      ts: ts1,
      workerSignature: auth.signWorkerRpcPayload(auth.canonicalAcquireSigningPayload(stolenCapForW1, ts1), keys.w2.privateKeyPem),
    });
    assert.strictEqual(res4aSig.ok, false);
    assert.strictEqual(res4aSig.code, 'INVALID_SIGNATURE');

    const mismatchedUidCap = auth.mintAdmissionCapability(
      {
        runId: 'cipeer04a_uidbind',
        workerUid: 2201,
        workerPubKey: keys.w2.publicKeyBase64Url,
        repositoryKind: 'admitted-fixture',
        fixtureKey: 'lodash-repo',
        expectedImageDigest: TEST_DIGEST,
        command: ['/usr/local/bin/node', '--version'],
        limits: { timeoutMs: 10_000, maxMemoryMb: 128, cpuCores: 1, maxPids: 32, maxDiskMb: 64 },
      },
      keys.cp.privateKeyPem,
    );
    const ts2 = Date.now();
    const res4aUid = sendJsonRpc(RUNTIME_ROOT, 'tpb-worker-2', socketPath, {
      method: 'acquire_run',
      capabilityToken: mismatchedUidCap,
      ts: ts2,
      workerSignature: auth.signWorkerRpcPayload(auth.canonicalAcquireSigningPayload(mismatchedUidCap, ts2), keys.w2.privateKeyPem),
    });
    assert.strictEqual(res4aUid.ok, false);
    assert.strictEqual(res4aUid.code, 'UNAUTHORIZED');
    record('PEER-04A', true, { stolenPoPCode: res4aSig.code, kernelUidBindCode: res4aUid.code });

    const validW2Cap = auth.mintAdmissionCapability(
      {
        runId: 'cipeer04b_valid',
        workerUid: 2202,
        workerPubKey: keys.w2.publicKeyBase64Url,
        repositoryKind: 'admitted-fixture',
        fixtureKey: 'lodash-repo',
        expectedImageDigest: TEST_DIGEST,
        command: ['/usr/local/bin/node', '--version'],
        limits: { timeoutMs: 10_000, maxMemoryMb: 128, cpuCores: 1, maxPids: 32, maxDiskMb: 64 },
      },
      keys.cp.privateKeyPem,
    );
    const ts3 = Date.now();
    const forged = sendJsonRpc(RUNTIME_ROOT, 'tpb-worker-2', socketPath, {
      method: 'acquire_run',
      capabilityToken: validW2Cap,
      ts: ts3,
      workerSignature: auth.signWorkerRpcPayload(auth.canonicalAcquireSigningPayload(validW2Cap, ts3), keys.w1.privateKeyPem),
    });
    assert.strictEqual(forged.ok, false);
    assert.strictEqual(forged.code, 'INVALID_SIGNATURE');

    const validAcquire = sendJsonRpc(RUNTIME_ROOT, 'tpb-worker-2', socketPath, {
      method: 'acquire_run',
      capabilityToken: validW2Cap,
      ts: ts3,
      workerSignature: auth.signWorkerRpcPayload(auth.canonicalAcquireSigningPayload(validW2Cap, ts3), keys.w2.privateKeyPem),
    });
    assert.strictEqual(validAcquire.ok, true);
    assert.strictEqual(validAcquire.brokerEpoch, 1);
    assert.strictEqual(validAcquire.brokerGen, 1);

    const ts4 = Date.now();
    const replayJtiSigned = sendJsonRpc(RUNTIME_ROOT, 'tpb-worker-2', socketPath, {
      method: 'acquire_run',
      capabilityToken: validW2Cap,
      ts: ts4,
      workerSignature: auth.signWorkerRpcPayload(auth.canonicalAcquireSigningPayload(validW2Cap, ts4), keys.w2.privateKeyPem),
    });
    assert.strictEqual(replayJtiSigned.ok, false);
    assert.strictEqual(replayJtiSigned.code, 'REPLAY');

    function makeRenew(seq, opId) {
      const draft = {
        method: 'renew_lease',
        runId: 'cipeer04b_valid',
        brokerEpoch: validAcquire.brokerEpoch,
        brokerGen: validAcquire.brokerGen,
        seq,
        opId,
        workerSignature: '',
      };
      draft.workerSignature = auth.signWorkerRpcPayload(auth.canonicalFencedRpcSigningPayload(draft), keys.w2.privateKeyPem);
      return draft;
    }

    assert.strictEqual(sendJsonRpc(RUNTIME_ROOT, 'tpb-worker-2', socketPath, makeRenew(1, 'op_ci_renew_01')).ok, true);
    assert.strictEqual(sendJsonRpc(RUNTIME_ROOT, 'tpb-worker-2', socketPath, makeRenew(2, 'op_ci_renew_02')).ok, true);
    const staleSeq = sendJsonRpc(RUNTIME_ROOT, 'tpb-worker-2', socketPath, makeRenew(1, 'op_ci_renew_03'));
    assert.strictEqual(staleSeq.ok, false);
    assert.strictEqual(staleSeq.code, 'REPLAY_SEQUENCE');
    record('PEER-04B', true, {
      forgedSig: forged.code,
      acquiredEpoch: validAcquire.brokerEpoch,
      jtiReplay: replayJtiSigned.code,
      seqReplay: staleSeq.code,
    });
  } finally {
    await terminateProcessAndWait({
      targetPid: brokerNodePid,
      wrapperChild: brokerChild,
      signal: 'SIGTERM',
      timeoutMs: 10_000,
      requireCleanExit: true,
    });
  }

  assert.strictEqual(fs.existsSync(socketPath), false, 'Clean broker shutdown must remove broker.sock');
  assert.strictEqual(isProcessAlive(brokerNodePid), false, 'Broker Node PID must not linger');
  assert.strictEqual(isProcessAlive(brokerChild.pid), false, 'Broker wrapper PID must not linger');

  fs.mkdirSync(REPORT_DIR, { recursive: true });
  const report = {
    schemaVersion: 'stage4.2-core-linux-ci-v1',
    generatedAt: new Date().toISOString(),
    nodeVersion: process.version,
    abi: process.versions.modules,
    qualifiedIsolation: providerAdapter.isQualifiedIsolationActive(),
    recordedImageDigest: isolationContract.RECORDED_IMAGE_DIGEST,
    brokerNodePidStopped: brokerNodePid,
    totalPassed: results.length,
    results,
  };
  fs.writeFileSync(path.join(REPORT_DIR, 'stage4-2-core-linux-report.json'), `${JSON.stringify(report, null, 2)}\n`);
  process.stdout.write(`ALL_${results.length}_CORE_CHECKS_PASSED\n`);
}

export async function runSelfTest() {
  // 1. Lock-holder PID parser & targeted child SIGKILL regression test (wrapper vs grandchild Node).
  assert.strictEqual(parseLockedPid('LOCKED:4242\n'), 4242);
  assert.strictEqual(parseLockedPid('noise\nLOCKED:9999\n'), 9999);
  assert.strictEqual(parseLockedPid('READY\n'), null);
  assert.throws(() => parseLockedPid('LOCKED:1\n'), /Invalid reported lock-holder PID/);
  assert.throws(() => parseLockedPid(`LOCKED:${MAX_LINUX_PID + 1}\n`), /Invalid reported lock-holder PID/);

  const wrapper = spawn(
    process.execPath,
    [
      '-e',
      `
      const { spawn } = require('child_process');
      const child = spawn(process.execPath, ['-e', "console.log('LOCKED:' + process.pid); setTimeout(() => {}, 30000);"], { stdio: ['ignore', 'pipe', 'inherit'] });
      child.stdout.on('data', (d) => process.stdout.write(d));
      child.on('exit', (code, sig) => process.exit(code ?? (sig ? 1 : 0)));
      `,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const childPid = await new Promise((resolve, reject) => {
    let out = '';
    const t = setTimeout(() => reject(new Error('self-test wrapper timeout')), 5_000);
    wrapper.stdout.on('data', (d) => {
      out += d.toString('utf8');
      const p = parseLockedPid(out);
      if (p !== null) {
        clearTimeout(t);
        resolve(p);
      }
    });
  });
  assert.notStrictEqual(childPid, wrapper.pid);
  await terminateProcessAndWait({
    targetPid: childPid,
    wrapperChild: wrapper,
    signal: 'SIGKILL',
    timeoutMs: 5_000,
    requireCleanExit: false,
  });
  assert.strictEqual(isProcessAlive(childPid), false);
  assert.strictEqual(isProcessAlive(wrapper.pid), false);

  // 2. Clean vs failed shutdown assertions in terminateProcessAndWait.
  const spawnWithSigtermExit = (exitCode) =>
    new Promise((resolve, reject) => {
      const ch = spawn(
        process.execPath,
        ['-e', `process.on('SIGTERM', () => process.exit(${exitCode})); process.stdout.write('READY\\n'); setTimeout(() => {}, 30000);`],
        { stdio: ['ignore', 'pipe', 'inherit'] },
      );
      let out = '';
      const t = setTimeout(() => reject(new Error('sigterm child ready timeout')), 5_000);
      ch.stdout.on('data', (d) => {
        out += d.toString('utf8');
        if (out.includes('READY')) {
          clearTimeout(t);
          resolve(ch);
        }
      });
    });

  if (process.platform !== 'win32') {
    const gracefulChild = await spawnWithSigtermExit(0);
    await terminateProcessAndWait({ targetPid: gracefulChild.pid, wrapperChild: gracefulChild, signal: 'SIGTERM', timeoutMs: 5_000, requireCleanExit: true });
  }

  const uncleanChild = await spawnWithSigtermExit(1);
  await assert.rejects(
    () => terminateProcessAndWait({ targetPid: uncleanChild.pid, wrapperChild: uncleanChild, signal: 'SIGTERM', timeoutMs: 5_000, requireCleanExit: true }),
    /exited uncleanly/,
  );

  // 3. sendJsonRpcOverSocket immediate rejection + EPIPE/ECONNRESET race tests.
  const closeServer = (srv) =>
    new Promise((resolve) => {
      const keepAlive = setTimeout(resolve, 2_000);
      srv.closeAllConnections?.();
      srv.close(() => {
        clearTimeout(keepAlive);
        resolve();
      });
    });

  const immediateRejectServer = (code) =>
    net.createServer((sock) => {
      sock.on('error', () => {});
      sock.end(`${JSON.stringify({ ok: false, code, message: 'rejected before data' })}\n`);
    });

  for (const [expectedCode, payloadBytes] of [
    ['UNAUTHORIZED_UID', 8 * 1024],
    ['SAME_UID_FORBIDDEN', 8 * 1024],
    ['UNAUTHORIZED_UID', 256 * 1024],
    ['SAME_UID_FORBIDDEN', 256 * 1024],
  ]) {
    const srv = immediateRejectServer(expectedCode);
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const { port } = srv.address();
    try {
      for (let i = 0; i < 15; i += 1) {
        const res = await sendJsonRpcOverSocket(net, { host: '127.0.0.1', port }, { method: 'probe', padding: 'x'.repeat(payloadBytes) }, 5_000);
        assert.deepStrictEqual(res, { ok: false, code: expectedCode, message: 'rejected before data' });
      }
    } finally {
      await closeServer(srv);
    }
  }

  // Transport connection failure remains distinct from broker JSON rejections.
  const deadSrv = net.createServer();
  await new Promise((r) => deadSrv.listen(0, '127.0.0.1', r));
  const deadPort = deadSrv.address().port;
  await closeServer(deadSrv);
  const connErr = await sendJsonRpcOverSocket(net, { host: '127.0.0.1', port: deadPort }, { method: 'probe' }, 5_000);
  assert.strictEqual(connErr.__connectError, 'ECONNREFUSED');

  // 4. PRE-04 subordinate UID/GID parser validation.
  assert.deepStrictEqual(
    assertSubordinateIdAllocations('runner:100000:65536\ntpb-broker:300000:65536\n', 'subuid'),
    { owner: 'tpb-broker', start: 300_000, count: 65_536 },
  );
  for (const [badText, pattern] of [
    ['runner:100000:65536\n', /Expected exactly 1 subuid/],
    ['tpb-broker:300000:65536\ntpb-broker:300000:65536\n', /Expected exactly 1 subuid/],
    ['tpb-broker:100000:65536\ntpb-broker:300000:65536\n', /Unexpected subuid allocation/],
    ['tpb-broker:300000:65536\ntpb-worker-1:100000:65536\n', /non-broker identity tpb-worker-1/],
    ['tpb-broker:300000:65536\ntpb-worker-2:165536:65536\n', /non-broker identity tpb-worker-2/],
    ['tpb-broker:300000:65536\ntpb-rogue-member:231072:65536\n', /non-broker identity tpb-rogue-member/],
    ['tpb-broker:300000:65536\ntpb-outsider:296608:65536\n', /non-broker identity tpb-outsider/],
    ['tpb-broker:300000:65536\n2201:100000:65536\n', /non-broker identity 2201/],
    ['2101:300000:65536\n', /Unexpected subuid allocation for 2101/],
    ['tpb-broker:300000\n', /Malformed subuid entry/],
    ['tpb-broker:300000:65536:extra\n', /Malformed subuid entry/],
    ['tpb-broker:abc:65536\n', /Malformed numeric subuid/],
    ['tpb-broker 300000 65536\n', /Malformed subuid entry/],
  ]) {
    assert.throws(() => assertSubordinateIdAllocations(badText, 'subuid'), pattern);
  }

  process.stdout.write('SELF_TEST_ALL_PASSED\n');
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  if (process.argv.includes('--self-test')) {
    runSelfTest().catch((err) => {
      console.error(err);
      process.exit(1);
    });
  } else {
    const cliArgs = parseArgs(process.argv.slice(2));
    runCoreSuite(cliArgs).catch((err) => {
      const reportDir = path.resolve(cliArgs['report-dir'] ?? '/tmp/stage4-2-evidence');
      fs.mkdirSync(reportDir, { recursive: true });
      fs.writeFileSync(
        path.join(reportDir, 'stage4-2-core-linux-failure.json'),
        `${JSON.stringify({ error: err?.message ?? String(err) }, null, 2)}\n`,
      );
      console.error(err);
      process.exit(1);
    });
  }
}
