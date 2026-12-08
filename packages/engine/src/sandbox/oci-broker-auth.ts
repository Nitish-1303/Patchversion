import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import {
  BROKER_CAPABILITY_AUDIENCE,
  BROKER_CAPABILITY_ISSUER,
  BROKER_CAPABILITY_MAX_TTL_MS,
  BROKER_CAPABILITY_VERSION,
  validateCapabilityClaimsPolicy,
  type AdmissionCapabilityClaims,
  type BrokerRpcRequest,
} from './oci-broker-protocol';

/**
 * Ed25519 asymmetric capability verification and worker proof-of-possession.
 * The broker holds ONLY the control-plane public key (K_cp_pub).
 * Workers never possess K_cp_priv and cannot forge admission capabilities.
 */

const TOKEN_PREFIX = 'tpbcap2';
const JTI_RE = /^[A-Za-z0-9_-]{16,128}$/;
const MAX_WORKER_KEY_BYTES = 16_384;
const STRICT_PKCS8_PEM_RE = /^-----BEGIN PRIVATE KEY-----\n([A-Za-z0-9+/=\n]+)\n-----END PRIVATE KEY-----$/;

export class WorkerKeyLoadError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'WorkerKeyLoadError';
  }
}

export interface Ed25519KeyPair {
  publicKeyBase64Url: string;
  privateKeyPem: string;
}

/**
 * Splits and validates an absolute path for descriptor-anchored Linux traversal.
 * Rejects relative traversal (`..`), `.`, empty segments, NUL bytes, and invalid basenames.
 */
function parseLinuxWorkerKeyComponents(rawKeyPath: string): { dirSegments: string[]; baseName: string } {
  if (rawKeyPath.includes('\0')) {
    throw new WorkerKeyLoadError('WORKER_KEY_PATH_INVALID', 'Worker private-key path contains a NUL byte.');
  }
  const rawSegments = rawKeyPath.split(/[\\/]+/);
  if (rawSegments.includes('..')) {
    throw new WorkerKeyLoadError('WORKER_KEY_PATH_INVALID', 'Worker private-key path must not contain ".." traversal segments.');
  }
  if (rawKeyPath.endsWith('/') || rawKeyPath.endsWith('\\')) {
    throw new WorkerKeyLoadError('WORKER_KEY_PATH_INVALID', 'Worker private-key path must name a file, not a directory.');
  }
  const resolvedPath = path.posix.resolve(rawKeyPath);
  if (!resolvedPath.startsWith('/')) {
    throw new WorkerKeyLoadError('WORKER_KEY_PATH_INVALID', 'Worker private-key path must resolve to an absolute POSIX path.');
  }
  const trimmed = resolvedPath.slice(1);
  const segments = trimmed === '' ? [] : trimmed.split('/');
  if (segments.length === 0) {
    throw new WorkerKeyLoadError('WORKER_KEY_PATH_INVALID', 'Worker private-key path must name a file.');
  }
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..' || seg.includes('\0')) {
      throw new WorkerKeyLoadError('WORKER_KEY_PATH_INVALID', 'Worker private-key path contains an invalid path component.');
    }
  }
  const baseName = segments[segments.length - 1]!;
  const dirSegments = segments.slice(0, -1);
  return { dirSegments, baseName };
}

/**
 * Race-safe persistent worker Ed25519 private-key loader.
 *
 * Security invariants:
 * - Never includes private-key material in errors or return diagnostics.
 * - Linux: walks every component from `/` using already-open directory descriptors via
 *   `/proc/self/fd/<dirFd>/<component>` with `O_DIRECTORY | O_NOFOLLOW` so symlinks and
 *   intermediate directory renames cannot divert opening. Keeps the final parent directory
 *   descriptor open until the key file descriptor is opened and `fstat`-validated.
 * - Node.js `fs.constants.O_PATH` is unavailable (`undefined` in tested Node v22), so
 *   ancestor directory traversal uses `O_PATH` when provided by the runtime and falls back
 *   to `O_RDONLY | O_DIRECTORY | O_NOFOLLOW`; under fallback `O_RDONLY`, intermediate
 *   ancestor directories must allow read+execute bits for the worker UID (and be root- or
 *   worker-owned without unsticky group/world write bits).
 * - Non-Linux (Windows development): O_NOFOLLOW / POSIX mode bits / numeric UID do not map
 *   cleanly to NTFS DACLs; validates !isSymbolicLink() via lstatSync plus fstat regular-file
 *   and nlink === 1 checks without silently treating Windows NTFS as multi-UID OS isolation.
 */
export function loadWorkerEd25519KeyPair(keyPath: string): Ed25519KeyPair {
  if (typeof keyPath !== 'string' || keyPath.trim() === '') {
    throw new WorkerKeyLoadError('WORKER_KEY_PATH_INVALID', 'Worker private-key path is required.');
  }
  const isLinux = process.platform === 'linux';
  const openFds = new Set<number>();

  const openTracked = (targetPath: string, flags: number): number => {
    const openedFd = fs.openSync(targetPath, flags);
    openFds.add(openedFd);
    return openedFd;
  };
  const closeTracked = (targetFd: number): void => {
    if (openFds.has(targetFd)) {
      openFds.delete(targetFd);
      fs.closeSync(targetFd);
    }
  };

  let pemText: string;
  try {
    let keyFd: number;
    let expectedUid: number | undefined;

    if (isLinux) {
      if (
        typeof fs.constants.O_NOFOLLOW !== 'number' ||
        fs.constants.O_NOFOLLOW === 0 ||
        typeof fs.constants.O_DIRECTORY !== 'number' ||
        fs.constants.O_DIRECTORY === 0
      ) {
        throw new WorkerKeyLoadError('WORKER_KEY_UNSUPPORTED_OS', 'O_NOFOLLOW and O_DIRECTORY are required on Linux.');
      }
      const myUid = process.getuid?.();
      if (myUid === undefined) {
        throw new WorkerKeyLoadError('WORKER_KEY_UID_UNAVAILABLE', 'process.getuid() is required on Linux.');
      }
      expectedUid = myUid;

      const { dirSegments, baseName } = parseLinuxWorkerKeyComponents(keyPath);
      const oPathFlagRaw = (fs.constants as unknown as Record<string, unknown>).O_PATH;
      const ancestorOpenMode =
        typeof oPathFlagRaw === 'number' && oPathFlagRaw !== 0 ? oPathFlagRaw : fs.constants.O_RDONLY;
      const ancestorFlags = ancestorOpenMode | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
      const finalDirFlags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;

      let curFd: number;
      try {
        curFd = openTracked('/', dirSegments.length === 0 ? finalDirFlags : ancestorFlags);
      } catch {
        throw new WorkerKeyLoadError('WORKER_KEY_DIR_UNAVAILABLE', 'Root directory could not be opened safely.');
      }

      // Fail closed if procfs descriptor links are unavailable or cannot be resolved.
      try {
        const procStat = fs.statSync(`/proc/self/fd/${curFd}`);
        if (!procStat.isDirectory()) {
          throw new Error('procfs fd is not a directory');
        }
      } catch {
        throw new WorkerKeyLoadError(
          'WORKER_KEY_PROCFS_UNAVAILABLE',
          'Linux procfs (/proc/self/fd) is required for descriptor-anchored worker key loading.',
        );
      }

      const validateAncestorDir = (stat: fs.Stats): void => {
        if (!stat.isDirectory()) {
          throw new WorkerKeyLoadError('WORKER_KEY_DIR_INVALID', 'Worker key ancestor path is not a directory.');
        }
        if (stat.uid !== 0 && stat.uid !== myUid) {
          throw new WorkerKeyLoadError(
            'WORKER_KEY_DIR_OWNER_MISMATCH',
            'Worker key ancestor directory must be owned by root or the worker UID.',
          );
        }
        const hasGroupOrOtherWrite = (stat.mode & 0o022) !== 0;
        const isStickyRootDir = stat.uid === 0 && (stat.mode & 0o1000) !== 0;
        if (hasGroupOrOtherWrite && !isStickyRootDir) {
          throw new WorkerKeyLoadError(
            'WORKER_KEY_DIR_PERMISSIONS_TOO_BROAD',
            'Worker key ancestor directory must not grant unsticky group or world write access.',
          );
        }
      };

      const validateFinalParentDir = (stat: fs.Stats): void => {
        if (!stat.isDirectory()) {
          throw new WorkerKeyLoadError('WORKER_KEY_DIR_INVALID', 'Worker key parent path is not a directory.');
        }
        if (stat.uid !== myUid) {
          throw new WorkerKeyLoadError(
            'WORKER_KEY_DIR_OWNER_MISMATCH',
            'Worker key directory owner UID does not match worker UID.',
          );
        }
        if ((stat.mode & 0o077) !== 0) {
          throw new WorkerKeyLoadError(
            'WORKER_KEY_DIR_PERMISSIONS_TOO_BROAD',
            'Worker key directory must deny all group and world permissions (requires 0700).',
          );
        }
      };

      const rootStat = fs.fstatSync(curFd);
      if (dirSegments.length === 0) {
        validateFinalParentDir(rootStat);
      } else {
        validateAncestorDir(rootStat);
      }

      for (let i = 0; i < dirSegments.length; i += 1) {
        const segment = dirSegments[i]!;
        const isFinalParent = i === dirSegments.length - 1;
        const stepPath = `/proc/self/fd/${curFd}/${segment}`;
        let nextFd: number;
        try {
          nextFd = openTracked(stepPath, isFinalParent ? finalDirFlags : ancestorFlags);
        } catch (err) {
          const errno = (err as NodeJS.ErrnoException).code;
          let isSymlink = errno === 'ELOOP';
          if (!isSymlink && errno === 'ENOTDIR') {
            try {
              isSymlink = fs.lstatSync(stepPath).isSymbolicLink();
            } catch {
              isSymlink = false;
            }
          }
          const code = isSymlink ? 'WORKER_KEY_SYMLINK_FORBIDDEN' : 'WORKER_KEY_DIR_UNAVAILABLE';
          throw new WorkerKeyLoadError(
            code,
            'Worker key directory component could not be safely opened without following symlinks.',
          );
        }
        closeTracked(curFd);
        curFd = nextFd;
        const stepStat = fs.fstatSync(curFd);
        if (isFinalParent) {
          validateFinalParentDir(stepStat);
        } else {
          validateAncestorDir(stepStat);
        }
      }

      // Keep final parent directory fd (`curFd`) open until the key file fd is opened and fstat-validated.
      // Include O_NONBLOCK when available so opening a FIFO fails fast before fstatSync rejects non-regular files.
      try {
        const nonBlockFlag = typeof fs.constants.O_NONBLOCK === 'number' ? fs.constants.O_NONBLOCK : 0;
        keyFd = openTracked(
          `/proc/self/fd/${curFd}/${baseName}`,
          fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | nonBlockFlag,
        );
      } catch (err) {
        const errno = (err as NodeJS.ErrnoException).code;
        const code = errno === 'ELOOP' ? 'WORKER_KEY_SYMLINK_FORBIDDEN' : 'WORKER_KEY_OPEN_FAILED';
        throw new WorkerKeyLoadError(code, 'Worker private-key file could not be safely opened.');
      }
    } else {
      if (keyPath.includes('\0') || keyPath.split(/[\\/]+/).includes('..')) {
        throw new WorkerKeyLoadError('WORKER_KEY_PATH_INVALID', 'Worker private-key path must not contain invalid or ".." segments.');
      }
      const resolvedPath = path.resolve(keyPath);
      const parentDir = path.dirname(resolvedPath);
      let dirLstat: fs.Stats;
      let keyLstat: fs.Stats;
      try {
        dirLstat = fs.lstatSync(parentDir);
        keyLstat = fs.lstatSync(resolvedPath);
      } catch {
        throw new WorkerKeyLoadError('WORKER_KEY_UNAVAILABLE', 'Worker private-key path cannot be inspected.');
      }
      if (dirLstat.isSymbolicLink() || keyLstat.isSymbolicLink()) {
        throw new WorkerKeyLoadError('WORKER_KEY_SYMLINK_FORBIDDEN', 'Worker private-key path and parent must not be symlinks.');
      }
      try {
        keyFd = openTracked(resolvedPath, fs.constants.O_RDONLY);
      } catch {
        throw new WorkerKeyLoadError('WORKER_KEY_OPEN_FAILED', 'Worker private-key file could not be safely opened.');
      }
    }

    const st = fs.fstatSync(keyFd);
    if (!st.isFile()) {
      throw new WorkerKeyLoadError('WORKER_KEY_NOT_REGULAR', 'Worker private key must be a regular file.');
    }
    if (st.nlink !== 1) {
      throw new WorkerKeyLoadError('WORKER_KEY_HARDLINK_FORBIDDEN', 'Worker private key must have hard-link count of exactly 1.');
    }
    if (st.size <= 0 || st.size > MAX_WORKER_KEY_BYTES) {
      throw new WorkerKeyLoadError('WORKER_KEY_SIZE_INVALID', 'Worker private-key file size is empty or exceeds limit.');
    }
    if (isLinux && expectedUid !== undefined) {
      if (st.uid !== expectedUid) {
        throw new WorkerKeyLoadError('WORKER_KEY_OWNER_MISMATCH', 'Worker private-key owner UID does not match worker UID.');
      }
      if ((st.mode & 0o077) !== 0) {
        throw new WorkerKeyLoadError('WORKER_KEY_PERMISSIONS_TOO_BROAD', 'Worker private-key file must deny all group and world access (requires 0600 or 0400).');
      }
    }

    const buf = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = fs.readSync(keyFd, buf, offset, st.size - offset, null);
      if (n <= 0) break;
      offset += n;
    }
    const extraProbe = Buffer.alloc(1);
    if (offset !== st.size || fs.readSync(keyFd, extraProbe, 0, 1, null) !== 0) {
      throw new WorkerKeyLoadError('WORKER_KEY_SIZE_INVALID', 'Worker private-key file length changed during bounded read.');
    }
    pemText = buf.subarray(0, offset).toString('utf8');
  } finally {
    const remaining = Array.from(openFds).reverse();
    openFds.clear();
    for (const fd of remaining) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore cleanup close failures so any primary WorkerKeyLoadError propagates intact.
      }
    }
  }

  const normalizedPem = pemText.replace(/\r\n/g, '\n').trim();
  const pemMatch = STRICT_PKCS8_PEM_RE.exec(normalizedPem);
  if (!pemMatch || pemMatch[1].replace(/\n/g, '').length === 0) {
    throw new WorkerKeyLoadError(
      'WORKER_KEY_ENCODING_INVALID',
      'Worker private key must contain a single strict Ed25519 PKCS#8 PEM block.',
    );
  }
  let privKey: crypto.KeyObject;
  try {
    privKey = crypto.createPrivateKey({ key: `${normalizedPem}\n`, format: 'pem' });
  } catch {
    throw new WorkerKeyLoadError('WORKER_KEY_ENCODING_INVALID', 'Worker private key PEM could not be parsed.');
  }
  if (privKey.asymmetricKeyType !== 'ed25519') {
    throw new WorkerKeyLoadError('WORKER_KEY_TYPE_INVALID', 'Worker private key must be Ed25519.');
  }
  const canonicalPrivatePem = privKey.export({ format: 'pem', type: 'pkcs8' }).toString();
  const pubKey = crypto.createPublicKey(privKey);
  const publicKeyBase64Url = Buffer.from(pubKey.export({ format: 'der', type: 'spki' })).toString('base64url');
  return {
    publicKeyBase64Url,
    privateKeyPem: canonicalPrivatePem,
  };
}

export interface ControlPlaneCapabilityRequest {
  runId: string;
  workerUid: number;
  workerPubKey: string;
  repositoryKind: 'admitted-fixture';
  fixtureKey: 'lodash-repo' | 'sample-repo';
  expectedImageDigest: string;
  command: string[];
  limits: AdmissionCapabilityClaims['limits'];
  ttlMs?: number;
}

/**
 * Typed control-plane issuer boundary. Live control-plane integration is an
 * explicit prerequisite tracked as a blocker until wired to an external KMS/issuer.
 */
export interface IControlPlaneCapabilityIssuer {
  issueAdmissionCapability(request: ControlPlaneCapabilityRequest): Promise<string> | string;
}

export function generateEd25519KeyPair(): Ed25519KeyPair {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const der = publicKey.export({ format: 'der', type: 'spki' });
  const pem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
  return {
    publicKeyBase64Url: Buffer.from(der).toString('base64url'),
    privateKeyPem: pem,
  };
}

export function publicKeyPemFromBase64Url(publicKeyBase64Url: string): string {
  const keyObj = parseEd25519PublicKey(publicKeyBase64Url);
  return keyObj.export({ format: 'pem', type: 'spki' }).toString();
}

export function publicKeyBase64UrlFromPem(publicKeyPem: string): string {
  const keyObj = crypto.createPublicKey(publicKeyPem);
  if (keyObj.asymmetricKeyType !== 'ed25519') {
    throw new Error('Control-plane public key must be Ed25519.');
  }
  return Buffer.from(keyObj.export({ format: 'der', type: 'spki' })).toString('base64url');
}

function parseEd25519PublicKey(publicKeyBase64Url: string): crypto.KeyObject {
  const der = Buffer.from(publicKeyBase64Url, 'base64url');
  const keyObj = crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
  if (keyObj.asymmetricKeyType !== 'ed25519') {
    throw new Error('Public key must be Ed25519.');
  }
  return keyObj;
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

export function canonicalAcquireSigningPayload(capabilityToken: string, ts: number): string {
  return JSON.stringify({
    v: 2,
    method: 'acquire_run',
    capSha256: sha256Hex(capabilityToken),
    ts,
  });
}

export function canonicalFencedRpcSigningPayload(
  request: Exclude<BrokerRpcRequest, { method: 'probe' } | { method: 'acquire_run' }>,
): string {
  let bodyDigest = '';
  if (request.method === 'create') {
    bodyDigest = sha256Hex(JSON.stringify(request.inputs));
  } else if (request.method === 'wait') {
    bodyDigest = sha256Hex(JSON.stringify({ timeoutMs: request.timeoutMs }));
  } else if (request.method === 'collect') {
    bodyDigest = sha256Hex(JSON.stringify(request.outputPaths));
  } else if (request.method === 'stop_and_cleanup') {
    bodyDigest = sha256Hex(JSON.stringify({
      reason: request.reason,
      pendingOutcome: request.pendingOutcome,
      exitCode: request.exitCode,
      outputs: request.outputs ?? null,
    }));
  } else {
    bodyDigest = sha256Hex('');
  }
  return JSON.stringify({
    v: 2,
    method: request.method,
    runId: request.runId,
    brokerEpoch: request.brokerEpoch,
    brokerGen: request.brokerGen,
    seq: request.seq,
    opId: request.opId,
    bodyDigest,
  });
}

export function signWorkerRpcPayload(payload: string, workerPrivateKeyPem: string): string {
  const keyObj = crypto.createPrivateKey(workerPrivateKeyPem);
  if (keyObj.asymmetricKeyType !== 'ed25519') {
    throw new Error('Worker private key must be Ed25519.');
  }
  return crypto.sign(null, Buffer.from(payload, 'utf8'), keyObj).toString('base64url');
}

export function verifyWorkerRpcSignature(
  payload: string,
  signatureBase64Url: string,
  workerPublicKeyBase64Url: string,
): boolean {
  try {
    const pub = parseEd25519PublicKey(workerPublicKeyBase64Url);
    const sig = Buffer.from(signatureBase64Url, 'base64url');
    if (sig.length !== 64) return false;
    return crypto.verify(null, Buffer.from(payload, 'utf8'), pub, sig);
  } catch {
    return false;
  }
}

/**
 * @internal Control-plane / test issuer helper only.
 * Never imported or executed by the runtime broker or workers.
 */
export function mintAdmissionCapability(
  input: Omit<AdmissionCapabilityClaims, 'v' | 'iss' | 'aud' | 'exp' | 'jti'> & {
    exp?: number;
    jti?: string;
    nowMs?: number;
  },
  controlPlanePrivateKeyPem: string,
): string {
  const policy = validateCapabilityClaimsPolicy(input);
  if (!policy.ok) {
    throw new Error(`Cannot mint admission capability (${policy.code}): ${policy.message}`);
  }
  parseEd25519PublicKey(input.workerPubKey);
  const now = input.nowMs ?? Date.now();
  const exp = input.exp ?? now + 60_000;
  if (!Number.isFinite(exp) || exp <= now || exp > now + BROKER_CAPABILITY_MAX_TTL_MS) {
    throw new Error('Capability exp must be within (now, now + BROKER_CAPABILITY_MAX_TTL_MS].');
  }
  const jti = input.jti ?? crypto.randomBytes(16).toString('hex');
  if (!JTI_RE.test(jti)) {
    throw new Error('Capability jti is invalid.');
  }
  const claims: AdmissionCapabilityClaims = {
    v: BROKER_CAPABILITY_VERSION,
    iss: BROKER_CAPABILITY_ISSUER,
    aud: BROKER_CAPABILITY_AUDIENCE,
    runId: input.runId,
    workerUid: input.workerUid,
    workerPubKey: input.workerPubKey,
    repositoryKind: input.repositoryKind,
    fixtureKey: input.fixtureKey,
    expectedImageDigest: input.expectedImageDigest,
    command: [...input.command],
    limits: { ...input.limits },
    exp,
    jti,
  };
  const encoded = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  const privKey = crypto.createPrivateKey(controlPlanePrivateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('Control-plane signing key must be Ed25519.');
  }
  const sig = crypto.sign(null, Buffer.from(encoded, 'utf8'), privKey).toString('base64url');
  return `${TOKEN_PREFIX}.${encoded}.${sig}`;
}

export type VerifyCapabilityResult =
  | { ok: true; claims: AdmissionCapabilityClaims }
  | { ok: false; code: string; message: string };

export function verifyAdmissionCapability(
  token: string,
  controlPlanePublicKeyPem: string,
  nowMs = Date.now(),
): VerifyCapabilityResult {
  if (typeof token !== 'string' || token.trim() === '') {
    return { ok: false, code: 'CAPABILITY_MISSING', message: 'Admission capability is missing.' };
  }
  const parts = token.trim().split('.');
  if (parts.length !== 3 || parts[0] !== TOKEN_PREFIX || !parts[1] || !parts[2]) {
    return { ok: false, code: 'CAPABILITY_MALFORMED', message: 'Admission capability format is invalid.' };
  }
  let verified = false;
  try {
    const pubKey = crypto.createPublicKey(controlPlanePublicKeyPem);
    if (pubKey.asymmetricKeyType !== 'ed25519') {
      return { ok: false, code: 'CAPABILITY_KEY_INVALID', message: 'Broker verification key must be Ed25519.' };
    }
    const sigBytes = Buffer.from(parts[2], 'base64url');
    if (sigBytes.length !== 64) {
      return { ok: false, code: 'INVALID_SIGNATURE', message: 'Capability signature length is invalid.' };
    }
    verified = crypto.verify(null, Buffer.from(parts[1], 'utf8'), pubKey, sigBytes);
  } catch {
    return { ok: false, code: 'INVALID_SIGNATURE', message: 'Capability signature verification failed.' };
  }
  if (!verified) {
    return { ok: false, code: 'INVALID_SIGNATURE', message: 'Capability signature is invalid.' };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return { ok: false, code: 'CAPABILITY_MALFORMED', message: 'Capability claims JSON is invalid.' };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, code: 'CAPABILITY_MALFORMED', message: 'Capability claims must be an object.' };
  }
  const body = raw as Record<string, unknown>;
  if (body.v !== BROKER_CAPABILITY_VERSION) {
    return { ok: false, code: 'CAPABILITY_MALFORMED', message: 'Unsupported capability version.' };
  }
  if (body.iss !== BROKER_CAPABILITY_ISSUER || body.aud !== BROKER_CAPABILITY_AUDIENCE) {
    return { ok: false, code: 'UNAUTHORIZED', message: 'Capability issuer or audience mismatch.' };
  }
  if (typeof body.exp !== 'number' || !Number.isFinite(body.exp)) {
    return { ok: false, code: 'CAPABILITY_MALFORMED', message: 'Capability expiration is invalid.' };
  }
  if (body.exp <= nowMs) {
    return { ok: false, code: 'CAPABILITY_EXPIRED', message: 'Admission capability has expired.' };
  }
  if (body.exp > nowMs + BROKER_CAPABILITY_MAX_TTL_MS) {
    return { ok: false, code: 'CAPABILITY_MALFORMED', message: 'Capability expiration exceeds maximum TTL.' };
  }
  if (typeof body.jti !== 'string' || !JTI_RE.test(body.jti)) {
    return { ok: false, code: 'CAPABILITY_MALFORMED', message: 'Capability jti is invalid.' };
  }
  if (typeof body.workerPubKey !== 'string') {
    return { ok: false, code: 'CAPABILITY_MALFORMED', message: 'workerPubKey is required.' };
  }
  try {
    parseEd25519PublicKey(body.workerPubKey);
  } catch {
    return { ok: false, code: 'CAPABILITY_MALFORMED', message: 'workerPubKey must be a valid Ed25519 SPKI key.' };
  }

  const candidate = {
    runId: body.runId as string,
    workerUid: body.workerUid as number,
    workerPubKey: body.workerPubKey,
    repositoryKind: body.repositoryKind as 'admitted-fixture',
    fixtureKey: body.fixtureKey as 'lodash-repo' | 'sample-repo',
    expectedImageDigest: body.expectedImageDigest as string,
    command: body.command as string[],
    limits: body.limits as AdmissionCapabilityClaims['limits'],
  };
  const policy = validateCapabilityClaimsPolicy(candidate);
  if (!policy.ok) {
    return policy;
  }

  return {
    ok: true,
    claims: {
      v: BROKER_CAPABILITY_VERSION,
      iss: BROKER_CAPABILITY_ISSUER,
      aud: BROKER_CAPABILITY_AUDIENCE,
      ...candidate,
      exp: body.exp,
      jti: body.jti,
    },
  };
}
