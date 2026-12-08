import { portableRelativePathViolations } from './isolation-contract';
import {
  isAcceptableOciRunId,
  parseGuestCommand,
  parseGuestLimits,
  reservedGuestPath,
  conflictingRelativePaths,
  type OciWorkerLimits,
} from './oci-guest-policy';
import type { OciRuntimeProbe } from './oci-runtime';

/**
 * Canonical Runtime Broker RPC protocol and state machine constants.
 */

export const BROKER_RUN_STATES = [
  'admitted',
  'create_dispatched',
  'running',
  'collect_dispatched',
  'stop_dispatched',
  'quarantined_create',
  'cleanup_failed',
  'interrupted',
  'retired_unproven',
  'completed',
  'failed',
  'cancelled',
  'workspace_cleaned',
] as const;

export type BrokerRunState = (typeof BROKER_RUN_STATES)[number];

export const TERMINAL_OUTCOMES = [
  'completed',
  'failed',
  'cancelled',
  'interrupted',
  'retired_unproven',
] as const;

export type TerminalOutcome = (typeof TERMINAL_OUTCOMES)[number];

export const BROKER_CAPABILITY_VERSION = 2 as const;
export const BROKER_CAPABILITY_ISSUER = 'trypatchbay-control-plane' as const;
export const BROKER_CAPABILITY_AUDIENCE = 'tpb-runtime-broker' as const;
export const BROKER_CAPABILITY_MAX_TTL_MS = 5 * 60_000;
export const BROKER_DEFAULT_LEASE_TTL_MS = 60_000;
export const BROKER_MAX_RPC_FRAME_BYTES = 16 * 1024 * 1024;
export const BROKER_MAX_INPUTS = 32;
export const BROKER_MAX_INPUT_BYTES = 1024 * 1024;
export const BROKER_MAX_TOTAL_INPUT_BYTES = 8 * 1024 * 1024;
export const BROKER_MAX_OUTPUTS = 32;

export const BROKER_LABEL_RUN_ID = 'tpb.run_id' as const;
export const BROKER_LABEL_GEN = 'tpb.gen' as const;
export const BROKER_LABEL_EPOCH = 'tpb.epoch' as const;

export interface AdmissionCapabilityClaims {
  v: 2;
  iss: typeof BROKER_CAPABILITY_ISSUER;
  aud: typeof BROKER_CAPABILITY_AUDIENCE;
  runId: string;
  workerUid: number;
  workerPubKey: string;
  repositoryKind: 'admitted-fixture';
  fixtureKey: 'lodash-repo' | 'sample-repo';
  expectedImageDigest: string;
  command: string[];
  limits: OciWorkerLimits;
  exp: number;
  jti: string;
}

export type BrokerRpcMethod =
  | 'probe'
  | 'acquire_run'
  | 'renew_lease'
  | 'create'
  | 'wait'
  | 'collect'
  | 'stop_and_cleanup'
  | 'recover_status';

export interface BrokerStagedInputDto {
  relativePath: string;
  sha256: string;
  base64: string;
}

export interface BrokerCollectedOutputDto {
  relativePath: string;
  kind: 'file' | 'symlink' | 'directory' | 'missing';
  base64?: string;
  symlinkTarget?: string;
  guestSha256?: string | null;
}

export interface BrokerProbeRequest {
  method: 'probe';
  expectedImageDigest: string;
}

export interface BrokerAcquireRunRequest {
  method: 'acquire_run';
  capabilityToken: string;
  workerSignature: string;
  ts: number;
}

export interface BrokerFencedBaseRequest {
  runId: string;
  brokerEpoch: number;
  brokerGen: number;
  seq: number;
  opId: string;
  workerSignature: string;
}

export interface BrokerRenewLeaseRequest extends BrokerFencedBaseRequest {
  method: 'renew_lease';
}

export interface BrokerCreateRequest extends BrokerFencedBaseRequest {
  method: 'create';
  inputs: BrokerStagedInputDto[];
}

export interface BrokerWaitRequest extends BrokerFencedBaseRequest {
  method: 'wait';
  timeoutMs: number;
}

export interface BrokerCollectRequest extends BrokerFencedBaseRequest {
  method: 'collect';
  outputPaths: string[];
}

export interface BrokerStopAndCleanupRequest extends BrokerFencedBaseRequest {
  method: 'stop_and_cleanup';
  reason: 'completed' | 'failed' | 'cancelled' | 'timeout';
  pendingOutcome: 'completed' | 'failed' | 'cancelled';
  exitCode: number | null;
  outputs?: { relativePath: string; workerSha256: string; byteLength: number }[];
}

export interface BrokerRecoverStatusRequest extends BrokerFencedBaseRequest {
  method: 'recover_status';
}

export type BrokerRpcRequest =
  | BrokerProbeRequest
  | BrokerAcquireRunRequest
  | BrokerRenewLeaseRequest
  | BrokerCreateRequest
  | BrokerWaitRequest
  | BrokerCollectRequest
  | BrokerStopAndCleanupRequest
  | BrokerRecoverStatusRequest;

export interface BrokerErrorResponse {
  ok: false;
  code: string;
  message: string;
  qualifiedIsolation: false;
  hostProcessFallback: false;
}

export type BrokerSuccessResponse =
  | {
      ok: true;
      method: 'probe';
      probe: OciRuntimeProbe;
      qualifiedIsolation: false;
      hostProcessFallback: false;
    }
  | {
      ok: true;
      method: 'acquire_run';
      runId: string;
      brokerEpoch: number;
      brokerGen: number;
      leaseExpiresAt: number;
      qualifiedIsolation: false;
      hostProcessFallback: false;
    }
  | {
      ok: true;
      method: 'renew_lease';
      leaseExpiresAt: number;
      qualifiedIsolation: false;
      hostProcessFallback: false;
    }
  | {
      ok: true;
      method: 'create';
      guestId: string;
      qualifiedIsolation: false;
      hostProcessFallback: false;
    }
  | {
      ok: true;
      method: 'wait';
      exitCode: number | null;
      timedOut: boolean;
      cancelled: boolean;
      reaped: boolean;
      outputsReady?: boolean;
      qualifiedIsolation: false;
      hostProcessFallback: false;
    }
  | {
      ok: true;
      method: 'collect';
      files: BrokerCollectedOutputDto[];
      exitCode: number | null;
      qualifiedIsolation: false;
      hostProcessFallback: false;
    }
  | {
      ok: true;
      method: 'stop_and_cleanup';
      terminalOutcome: TerminalOutcome;
      state: BrokerRunState;
      terminationAccepted: boolean;
      workspaceMarkedClean: boolean;
      qualifiedIsolation: false;
      hostProcessFallback: false;
    }
  | {
      ok: true;
      method: 'recover_status';
      state: BrokerRunState;
      terminalOutcome: TerminalOutcome | null;
      guestId: string | null;
      daemonCreateUnproven: boolean;
      qualifiedIsolation: false;
      hostProcessFallback: false;
    };

export type BrokerRpcResponse = BrokerSuccessResponse | BrokerErrorResponse;

const DIGEST_RE = /^sha256:[a-f0-9]{64}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const OP_ID_RE = /^[A-Za-z0-9_-]{8,96}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function brokerGuestName(runId: string, brokerGen: number): string {
  if (!isAcceptableOciRunId(runId) || !Number.isInteger(brokerGen) || brokerGen < 1) {
    throw new Error('Invalid runId or brokerGen for guest name.');
  }
  return `tpb-${runId}-g${brokerGen}`;
}

export function validateBrokerStagedInputs(
  value: unknown,
): { ok: true; inputs: { relativePath: string; sha256: string; bytes: Buffer }[] } | { ok: false; code: string; message: string } {
  if (!Array.isArray(value) || value.length > BROKER_MAX_INPUTS) {
    return { ok: false, code: 'INPUT_REJECTED', message: 'Inputs are missing or exceed the limit.' };
  }
  const parsed: { relativePath: string; sha256: string; bytes: Buffer }[] = [];
  let totalBytes = 0;
  for (const item of value) {
    if (!isRecord(item)) return { ok: false, code: 'INPUT_REJECTED', message: 'An input item is invalid.' };
    if (
      typeof item.relativePath !== 'string' ||
      portableRelativePathViolations(item.relativePath).length > 0 ||
      reservedGuestPath(item.relativePath)
    ) {
      return { ok: false, code: 'INPUT_REJECTED', message: 'Input path escapes the workspace or uses a reserved sentinel.' };
    }
    if (typeof item.sha256 !== 'string' || !SHA256_RE.test(item.sha256)) {
      return { ok: false, code: 'INPUT_REJECTED', message: 'Input sha256 is invalid.' };
    }
    if (typeof item.base64 !== 'string' || item.base64.length > 2_000_000) {
      return { ok: false, code: 'INPUT_REJECTED', message: 'Input base64 payload exceeds limit.' };
    }
    const bytes = Buffer.from(item.base64, 'base64');
    if (bytes.length > BROKER_MAX_INPUT_BYTES) {
      return { ok: false, code: 'INPUT_REJECTED', message: 'An input exceeds 1 MiB.' };
    }
    totalBytes += bytes.length;
    if (totalBytes > BROKER_MAX_TOTAL_INPUT_BYTES) {
      return { ok: false, code: 'INPUT_REJECTED', message: 'Total staged inputs exceed 8 MiB.' };
    }
    parsed.push({ relativePath: item.relativePath, sha256: item.sha256, bytes });
  }
  if (conflictingRelativePaths(parsed.map((item) => item.relativePath))) {
    return { ok: false, code: 'INPUT_REJECTED', message: 'Input paths are duplicated or nested.' };
  }
  return { ok: true, inputs: parsed };
}

export function validateBrokerOutputPaths(
  value: unknown,
): { ok: true; outputPaths: string[] } | { ok: false; code: string; message: string } {
  if (!Array.isArray(value) || value.length < 1 || value.length > BROKER_MAX_OUTPUTS) {
    return { ok: false, code: 'OUTPUT_REJECTED', message: 'Output paths are missing or exceed limit.' };
  }
  const paths: string[] = [];
  for (const item of value) {
    if (
      typeof item !== 'string' ||
      portableRelativePathViolations(item).length > 0 ||
      reservedGuestPath(item)
    ) {
      return { ok: false, code: 'OUTPUT_REJECTED', message: 'Output path escapes the workspace or uses a reserved sentinel.' };
    }
    paths.push(item);
  }
  if (conflictingRelativePaths(paths)) {
    return { ok: false, code: 'OUTPUT_REJECTED', message: 'Output paths are duplicated or nested.' };
  }
  return { ok: true, outputPaths: paths };
}

export function parseBrokerRpcRequest(
  raw: unknown,
): { ok: true; request: BrokerRpcRequest } | { ok: false; code: string; message: string } {
  if (!isRecord(raw) || typeof raw.method !== 'string') {
    return { ok: false, code: 'REQUEST_REJECTED', message: 'RPC request must be an object with a method.' };
  }
  if (raw.method === 'probe') {
    if (typeof raw.expectedImageDigest !== 'string' || !DIGEST_RE.test(raw.expectedImageDigest)) {
      return { ok: false, code: 'IMAGE_DIGEST_INVALID', message: 'Expected image digest must be a sha256 pin.' };
    }
    if (Object.keys(raw).some((key) => key !== 'method' && key !== 'expectedImageDigest')) {
      return { ok: false, code: 'REQUEST_FIELD_REJECTED', message: 'Unexpected field in probe request.' };
    }
    return { ok: true, request: { method: 'probe', expectedImageDigest: raw.expectedImageDigest } };
  }
  if (raw.method === 'acquire_run') {
    if (
      typeof raw.capabilityToken !== 'string' ||
      raw.capabilityToken.length === 0 ||
      raw.capabilityToken.length > 8192 ||
      typeof raw.workerSignature !== 'string' ||
      raw.workerSignature.length === 0 ||
      raw.workerSignature.length > 512 ||
      typeof raw.ts !== 'number' ||
      !Number.isFinite(raw.ts)
    ) {
      return { ok: false, code: 'REQUEST_REJECTED', message: 'Invalid acquire_run request fields.' };
    }
    if (Object.keys(raw).some((key) => !['method', 'capabilityToken', 'workerSignature', 'ts'].includes(key))) {
      return { ok: false, code: 'REQUEST_FIELD_REJECTED', message: 'Unexpected field in acquire_run request.' };
    }
    return {
      ok: true,
      request: {
        method: 'acquire_run',
        capabilityToken: raw.capabilityToken,
        workerSignature: raw.workerSignature,
        ts: raw.ts,
      },
    };
  }

  if (
    typeof raw.runId !== 'string' ||
    !isAcceptableOciRunId(raw.runId) ||
    typeof raw.brokerEpoch !== 'number' ||
    !Number.isInteger(raw.brokerEpoch) ||
    raw.brokerEpoch < 1 ||
    typeof raw.brokerGen !== 'number' ||
    !Number.isInteger(raw.brokerGen) ||
    raw.brokerGen < 1 ||
    typeof raw.seq !== 'number' ||
    !Number.isInteger(raw.seq) ||
    raw.seq < 1 ||
    typeof raw.opId !== 'string' ||
    !OP_ID_RE.test(raw.opId) ||
    typeof raw.workerSignature !== 'string' ||
    raw.workerSignature.length === 0 ||
    raw.workerSignature.length > 512
  ) {
    return { ok: false, code: 'REQUEST_REJECTED', message: 'Invalid fenced RPC header fields.' };
  }

  const base: BrokerFencedBaseRequest = {
    runId: raw.runId,
    brokerEpoch: raw.brokerEpoch,
    brokerGen: raw.brokerGen,
    seq: raw.seq,
    opId: raw.opId,
    workerSignature: raw.workerSignature,
  };

  if (raw.method === 'renew_lease' || raw.method === 'recover_status') {
    const allowed = new Set(['method', 'runId', 'brokerEpoch', 'brokerGen', 'seq', 'opId', 'workerSignature']);
    if (Object.keys(raw).some((k) => !allowed.has(k))) {
      return { ok: false, code: 'REQUEST_FIELD_REJECTED', message: `Unexpected field in ${raw.method} request.` };
    }
    return { ok: true, request: { ...base, method: raw.method } };
  }
  if (raw.method === 'create') {
    const allowed = new Set(['method', 'runId', 'brokerEpoch', 'brokerGen', 'seq', 'opId', 'workerSignature', 'inputs']);
    if (Object.keys(raw).some((k) => !allowed.has(k))) {
      return { ok: false, code: 'REQUEST_FIELD_REJECTED', message: 'Unexpected field in create request.' };
    }
    const inputs = validateBrokerStagedInputs(raw.inputs ?? []);
    if (!inputs.ok) return inputs;
    return { ok: true, request: { ...base, method: 'create', inputs: (raw.inputs ?? []) as BrokerStagedInputDto[] } };
  }
  if (raw.method === 'wait') {
    const allowed = new Set(['method', 'runId', 'brokerEpoch', 'brokerGen', 'seq', 'opId', 'workerSignature', 'timeoutMs']);
    if (Object.keys(raw).some((k) => !allowed.has(k))) {
      return { ok: false, code: 'REQUEST_FIELD_REJECTED', message: 'Unexpected field in wait request.' };
    }
    if (typeof raw.timeoutMs !== 'number' || !Number.isInteger(raw.timeoutMs) || raw.timeoutMs < 1 || raw.timeoutMs > 360_000) {
      return { ok: false, code: 'LIMITS_REJECTED', message: 'Invalid wait timeoutMs.' };
    }
    return { ok: true, request: { ...base, method: 'wait', timeoutMs: raw.timeoutMs } };
  }
  if (raw.method === 'collect') {
    const allowed = new Set(['method', 'runId', 'brokerEpoch', 'brokerGen', 'seq', 'opId', 'workerSignature', 'outputPaths']);
    if (Object.keys(raw).some((k) => !allowed.has(k))) {
      return { ok: false, code: 'REQUEST_FIELD_REJECTED', message: 'Unexpected field in collect request.' };
    }
    const outputs = validateBrokerOutputPaths(raw.outputPaths);
    if (!outputs.ok) return outputs;
    return { ok: true, request: { ...base, method: 'collect', outputPaths: outputs.outputPaths } };
  }
  if (raw.method === 'stop_and_cleanup') {
    const allowed = new Set([
      'method',
      'runId',
      'brokerEpoch',
      'brokerGen',
      'seq',
      'opId',
      'workerSignature',
      'reason',
      'pendingOutcome',
      'exitCode',
      'outputs',
    ]);
    if (Object.keys(raw).some((k) => !allowed.has(k))) {
      return { ok: false, code: 'REQUEST_FIELD_REJECTED', message: 'Unexpected field in stop_and_cleanup request.' };
    }
    if (raw.reason !== 'completed' && raw.reason !== 'failed' && raw.reason !== 'cancelled' && raw.reason !== 'timeout') {
      return { ok: false, code: 'REQUEST_REJECTED', message: 'Invalid cleanup reason.' };
    }
    if (raw.pendingOutcome !== 'completed' && raw.pendingOutcome !== 'failed' && raw.pendingOutcome !== 'cancelled') {
      return { ok: false, code: 'REQUEST_REJECTED', message: 'Invalid pendingOutcome.' };
    }
    if (raw.exitCode !== null && (typeof raw.exitCode !== 'number' || !Number.isInteger(raw.exitCode))) {
      return { ok: false, code: 'REQUEST_REJECTED', message: 'Invalid exitCode.' };
    }
    let validatedOutputs: { relativePath: string; workerSha256: string; byteLength: number }[] | undefined;
    if (raw.outputs !== undefined) {
      if (!Array.isArray(raw.outputs) || raw.outputs.length > BROKER_MAX_OUTPUTS) {
        return { ok: false, code: 'OUTPUT_REJECTED', message: 'Cleanup outputs must be an array within limits.' };
      }
      validatedOutputs = [];
      for (const item of raw.outputs) {
        if (!isRecord(item)) {
          return { ok: false, code: 'OUTPUT_REJECTED', message: 'A cleanup output summary is invalid.' };
        }
        if (Object.keys(item).some((k) => k !== 'relativePath' && k !== 'workerSha256' && k !== 'byteLength')) {
          return { ok: false, code: 'REQUEST_FIELD_REJECTED', message: 'Unexpected field in cleanup output summary.' };
        }
        if (
          typeof item.relativePath !== 'string' ||
          portableRelativePathViolations(item.relativePath).length > 0 ||
          reservedGuestPath(item.relativePath) ||
          typeof item.workerSha256 !== 'string' ||
          (item.workerSha256 !== '' && !SHA256_RE.test(item.workerSha256)) ||
          typeof item.byteLength !== 'number' ||
          !Number.isInteger(item.byteLength) ||
          item.byteLength < 0 ||
          item.byteLength > BROKER_MAX_INPUT_BYTES
        ) {
          return { ok: false, code: 'OUTPUT_REJECTED', message: 'Cleanup output summary fields are invalid.' };
        }
        validatedOutputs.push({
          relativePath: item.relativePath,
          workerSha256: item.workerSha256,
          byteLength: item.byteLength,
        });
      }
    }
    return {
      ok: true,
      request: {
        ...base,
        method: 'stop_and_cleanup',
        reason: raw.reason,
        pendingOutcome: raw.pendingOutcome,
        exitCode: raw.exitCode,
        outputs: validatedOutputs,
      },
    };
  }
  return { ok: false, code: 'REQUEST_REJECTED', message: 'Unsupported broker RPC method.' };
}

export function validateCapabilityClaimsPolicy(
  claims: Omit<AdmissionCapabilityClaims, 'v' | 'iss' | 'aud' | 'exp' | 'jti'>,
): { ok: true } | { ok: false; code: string; message: string } {
  if (!isAcceptableOciRunId(claims.runId)) {
    return { ok: false, code: 'RUN_ID_REJECTED', message: 'The run id must be a single token.' };
  }
  if (!Number.isInteger(claims.workerUid) || claims.workerUid < 0) {
    return { ok: false, code: 'WORKER_UID_INVALID', message: 'workerUid must be a non-negative integer.' };
  }
  if (claims.repositoryKind !== 'admitted-fixture') {
    return { ok: false, code: 'ADMISSION_REFUSED', message: 'Only admitted fixtures are supported.' };
  }
  if (claims.fixtureKey !== 'lodash-repo' && claims.fixtureKey !== 'sample-repo') {
    return { ok: false, code: 'ADMISSION_REFUSED', message: 'Fixture is not on the allowlist.' };
  }
  if (!DIGEST_RE.test(claims.expectedImageDigest)) {
    return { ok: false, code: 'IMAGE_DIGEST_INVALID', message: 'Expected image digest must be a sha256 pin.' };
  }
  const cmd = parseGuestCommand(claims.command);
  if (!Array.isArray(cmd)) return { ok: false, code: cmd.code, message: cmd.message };
  const lim = parseGuestLimits(claims.limits);
  if (!('timeoutMs' in lim)) return { ok: false, code: lim.code, message: lim.message };
  return { ok: true };
}
