import { portableRelativePathViolations } from './isolation-contract';

/**
 * Guest policy for the OCI worker.
 * Values here are chosen by the worker. A request cannot replace them.
 */

export const OCI_GUEST_ENV: Readonly<Record<'PATH' | 'CI' | 'NODE_ENV', string>> = {
  PATH: '/usr/local/bin:/usr/bin',
  CI: 'true',
  NODE_ENV: 'test',
};

export const OCI_GUEST_USER = '65534:65534';

export const OCI_ACCEPTED_DAEMON_MODE = 'rootless' as const;

const EXECUTABLE = /^\/(?:usr\/local\/bin|usr\/bin|bin)\/[A-Za-z0-9._+-]+$/;
const ARGUMENT = /^[A-Za-z0-9._+:@/=-]{1,200}$/;
const RUN_ID = /^[A-Za-z0-9_-]{8,80}$/;

export function isAcceptableOciRunId(runId: string): boolean {
  return RUN_ID.test(runId);
}
const DIGEST = /^sha256:[a-f0-9]{64}$/;
const SHA256 = /^[a-f0-9]{64}$/;

const REQUEST_FIELDS = new Set([
  'runId',
  'repositoryKind',
  'fixtureKey',
  'expectedImageDigest',
  'command',
  'inputs',
  'outputPaths',
  'limits',
]);

const SECRET_NAME = /token|secret|password|credential|database_url|postgres|aws_|azure_|gcp_|api_key|private_key|signing_secret/i;

export interface OciWorkerLimits {
  timeoutMs: number;
  maxMemoryMb: number;
  cpuCores: number;
  maxPids: number;
  maxDiskMb: number;
}

export interface OciWorkerRunRequest {
  runId: string;
  repositoryKind: 'admitted-fixture';
  fixtureKey: 'lodash-repo' | 'sample-repo';
  expectedImageDigest: string;
  command: string[];
  inputs: { relativePath: string; sha256: string; bytes: Buffer }[];
  outputPaths: string[];
  limits: OciWorkerLimits;
}

export interface PolicyRejection {
  ok: false;
  code: string;
  message: string;
}

export function isControlPlaneSecretName(key: string): boolean {
  return SECRET_NAME.test(key);
}

export function controlPlaneSecretNames(env: NodeJS.ProcessEnv): string[] {
  return Object.keys(env)
    .filter((key) => isControlPlaneSecretName(key) && typeof env[key] === 'string' && env[key] !== '')
    .sort();
}

const ROOTLESS_DOCKER_HOST = /^unix:\/\/\/run\/user\/[0-9]+\/docker\.sock$/;

/** Only a rootless per-user socket is accepted. Desktop pipes and /var/run/docker.sock are not. */
export function approvedRootlessDockerHost(env: NodeJS.ProcessEnv): string | null {
  const value = env.DOCKER_HOST;
  if (typeof value !== 'string' || !ROOTLESS_DOCKER_HOST.test(value)) return null;
  return value;
}

export function dockerCliEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'PATHEXT', 'ComSpec', 'TEMP', 'TMP', 'HOME', 'USERPROFILE']) {
    const value = source[key];
    if (typeof value === 'string' && value.length > 0) env[key] = value;
  }
  const dockerHost = approvedRootlessDockerHost(source);
  if (dockerHost) env.DOCKER_HOST = dockerHost;
  return env;
}

export function assessDockerSecurityOptions(options: readonly string[]): {
  daemonMode: 'rootless' | 'rootful' | 'unknown';
  acceptableDaemon: boolean;
  message: string;
} {
  if (options.length === 0) {
    return {
      daemonMode: 'unknown',
      acceptableDaemon: false,
      message: 'Docker reported no security options. Refusing the daemon.',
    };
  }
  if (options.some((option) => option.toLowerCase().includes('rootless'))) {
    return {
      daemonMode: 'rootless',
      acceptableDaemon: true,
      message: 'Docker daemon reports rootless mode.',
    };
  }
  return {
    daemonMode: 'rootful',
    acceptableDaemon: false,
    message: 'Refusing a rootful Docker daemon. Docker Desktop and the default privileged socket stay unavailable.',
  };
}

export interface DockerCreateSpec {
  runId: string;
  imageDigest: string;
  command: readonly string[];
  limits: OciWorkerLimits;
  guestName?: string;
  labels?: Readonly<Record<string, string>>;
  clearEntrypoint?: boolean;
}

/** Worker-owned sentinel. The guest command does not choose this path. */
export const WORKSPACE_READY_PATH = '/workspace/.tpb-ready';

/**
 * The container command stays inside the image. The requested argv is passed
 * to exec as separate arguments, not interpolated into the shell text.
 * PID 1 records the workload exit code, then waits so the worker can copy
 * outputs off the tmpfs before the mount disappears.
 */
export function guestBootstrapCommand(command: readonly string[]): string[] {
  return [
    '/usr/bin/env',
    '-i',
    `PATH=${OCI_GUEST_ENV.PATH}`,
    `CI=${OCI_GUEST_ENV.CI}`,
    `NODE_ENV=${OCI_GUEST_ENV.NODE_ENV}`,
    '/bin/sh',
    '-c',
    'while [ ! -f /workspace/.tpb-ready ]; do sleep 0.05; done; unset PWD OLDPWD; "$@"; code=$?; printf "%s\\n" "$code" > /workspace/.tpb-exit; while [ ! -f /workspace/.tpb-collected ]; do sleep 0.05; done; exit "$code"',
    'tpb-bootstrap',
    ...command,
  ];
}

export function reservedGuestPath(relativePath: string): boolean {
  return relativePath.split('/').some((segment) => segment.startsWith('.tpb-'));
}

export function conflictingRelativePaths(paths: readonly string[]): boolean {
  const ordered = [...paths].sort();
  for (let index = 0; index < ordered.length; index += 1) {
    for (let later = index + 1; later < ordered.length; later += 1) {
      if (ordered[index] === ordered[later] || ordered[later].startsWith(`${ordered[index]}/`)) return true;
    }
  }
  return false;
}

export function dockerCreateArguments(spec: DockerCreateSpec): string[] {
  const args = [
    'create',
    '--name',
    spec.guestName ?? `tpb-${spec.runId}`,
  ];
  if (spec.clearEntrypoint) {
    args.push('--entrypoint', '');
  }
  if (spec.labels) {
    for (const key of Object.keys(spec.labels).sort()) {
      args.push('--label', `${key}=${spec.labels[key]}`);
    }
  }
  args.push(
    '--network',
    'none',
    '--read-only',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--user',
    OCI_GUEST_USER,
    '--memory',
    `${spec.limits.maxMemoryMb}m`,
    '--memory-swap',
    `${spec.limits.maxMemoryMb}m`,
    '--cpus',
    String(spec.limits.cpuCores),
    '--pids-limit',
    String(spec.limits.maxPids),
    '--tmpfs',
    `/workspace:rw,nosuid,nodev,size=${spec.limits.maxDiskMb}m,uid=65534,gid=65534`,
    '--workdir',
    '/workspace',
    '-e',
    `PATH=${OCI_GUEST_ENV.PATH}`,
    '-e',
    `CI=${OCI_GUEST_ENV.CI}`,
    '-e',
    `NODE_ENV=${OCI_GUEST_ENV.NODE_ENV}`,
    spec.imageDigest,
    ...spec.command,
  );
  return args;
}

export function dockerArgumentsAreConfined(args: readonly string[]): boolean {
  const text = args.join('\n');
  if (text.includes('--privileged') || text.includes('seccomp=unconfined') || text.includes('--cap-add')) return false;
  if (args.includes('-v') || args.includes('--volume') || args.includes('--mount')) return false;
  if (args.includes('--pid') || args.includes('--ipc') || args.includes('--uts')) return false;
  const networkAt = args.indexOf('--network');
  if (networkAt < 0 || args[networkAt + 1] !== 'none') return false;
  if (!args.includes('--read-only') || !args.includes('--cap-drop') || args[args.indexOf('--cap-drop') + 1] !== 'ALL') return false;
  if (!args.includes('no-new-privileges')) return false;
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] !== '-e') continue;
    const key = (args[index + 1] ?? '').split('=')[0];
    if (key !== 'PATH' && key !== 'CI' && key !== 'NODE_ENV') return false;
  }
  if (!args.includes(`PATH=${OCI_GUEST_ENV.PATH}`)) return false;
  return true;
}

function rejection(code: string, message: string): PolicyRejection {
  return { ok: false, code, message };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function integerIn(value: unknown, min: number, max: number): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) return null;
  return value;
}

export function parseGuestLimits(value: unknown): OciWorkerLimits | PolicyRejection {
  if (!isRecord(value)) return rejection('LIMITS_REJECTED', 'Execution limits must be an object.');
  const timeoutMs = integerIn(value.timeoutMs, 1_000, 360_000);
  const maxMemoryMb = integerIn(value.maxMemoryMb, 32, 2_048);
  const cpuCores = integerIn(value.cpuCores, 1, 2);
  const maxPids = integerIn(value.maxPids, 8, 256);
  const maxDiskMb = integerIn(value.maxDiskMb, 16, 2_048);
  if (timeoutMs === null || maxMemoryMb === null || cpuCores === null || maxPids === null || maxDiskMb === null) {
    return rejection('LIMITS_REJECTED', 'Execution limits are missing or outside the worker bounds.');
  }
  return { timeoutMs, maxMemoryMb, cpuCores, maxPids, maxDiskMb };
}

export function parseGuestCommand(value: unknown): string[] | PolicyRejection {
  if (!Array.isArray(value) || value.length < 1 || value.length > 8) {
    return rejection('COMMAND_REJECTED', 'The guest command must be a short argument list.');
  }
  const command: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const token = value[index];
    if (typeof token !== 'string' || token.includes('..') || token.toLowerCase().includes('docker.sock')) {
      return rejection('COMMAND_REJECTED', 'The guest command contains a refused token.');
    }
    if (index === 0) {
      if (!EXECUTABLE.test(token)) return rejection('COMMAND_REJECTED', 'The guest executable must be an absolute image path.');
    } else if (!ARGUMENT.test(token)) {
      return rejection('COMMAND_REJECTED', 'A guest argument contains a refused character.');
    }
    command.push(token);
  }
  return command;
}

function parseInputs(value: unknown): OciWorkerRunRequest['inputs'] | PolicyRejection {
  if (!Array.isArray(value) || value.length > 32) return rejection('INPUT_REJECTED', 'Inputs are missing or too many.');
  const inputs: OciWorkerRunRequest['inputs'] = [];
  let total = 0;
  for (const item of value) {
    if (!isRecord(item)) return rejection('INPUT_REJECTED', 'An input is not an object.');
    if (typeof item.relativePath !== 'string' || portableRelativePathViolations(item.relativePath).length > 0 || reservedGuestPath(item.relativePath)) {
      return rejection('INPUT_REJECTED', 'An input path escapes the workspace or uses a worker sentinel.');
    }
    if (typeof item.sha256 !== 'string' || !SHA256.test(item.sha256)) {
      return rejection('INPUT_REJECTED', 'An input hash is not a sha256.');
    }
    if (typeof item.base64 !== 'string' || item.base64.length > 2_000_000) {
      return rejection('INPUT_REJECTED', 'An input payload is refused.');
    }
    const bytes = Buffer.from(item.base64, 'base64');
    if (bytes.length > 1024 * 1024) return rejection('INPUT_REJECTED', 'An input is larger than 1 MiB.');
    total += bytes.length;
    if (total > 8 * 1024 * 1024) return rejection('INPUT_REJECTED', 'Inputs exceed 8 MiB.');
    inputs.push({ relativePath: item.relativePath, sha256: item.sha256, bytes });
  }
  if (conflictingRelativePaths(inputs.map((input) => input.relativePath))) {
    return rejection('INPUT_REJECTED', 'Input paths are duplicated or nested.');
  }
  return inputs;
}

function parseOutputs(value: unknown): string[] | PolicyRejection {
  if (!Array.isArray(value) || value.length < 1 || value.length > 32) {
    return rejection('OUTPUT_REJECTED', 'Declared outputs are missing or too many.');
  }
  const paths: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || portableRelativePathViolations(item).length > 0 || reservedGuestPath(item)) {
      return rejection('OUTPUT_REJECTED', 'A declared output path escapes the workspace or uses a worker sentinel.');
    }
    paths.push(item);
  }
  if (conflictingRelativePaths(paths)) {
    return rejection('OUTPUT_REJECTED', 'Output paths are duplicated or nested.');
  }
  return paths;
}

export function parseWorkerRunRequest(value: unknown): { ok: true; request: OciWorkerRunRequest } | PolicyRejection {
  if (!isRecord(value)) return rejection('REQUEST_REJECTED', 'The worker request must be an object.');
  for (const key of Object.keys(value)) {
    if (!REQUEST_FIELDS.has(key)) return rejection('REQUEST_FIELD_REJECTED', `Request field ${key} is refused.`);
  }
  if (typeof value.runId !== 'string' || !isAcceptableOciRunId(value.runId)) {
    return rejection('RUN_ID_REJECTED', 'The run id must be a single token.');
  }
  if (value.repositoryKind !== 'admitted-fixture') {
    return rejection('ADMISSION_REFUSED', 'Only an admitted fixture can be requested.');
  }
  if (value.fixtureKey !== 'lodash-repo' && value.fixtureKey !== 'sample-repo') {
    return rejection('ADMISSION_REFUSED', 'The fixture is not on the execution allowlist.');
  }
  if (typeof value.expectedImageDigest !== 'string' || !DIGEST.test(value.expectedImageDigest)) {
    return rejection('IMAGE_DIGEST_INVALID', 'The expected image digest must be a sha256 pin.');
  }
  const command = parseGuestCommand(value.command);
  if (!Array.isArray(command)) return command;
  const inputs = parseInputs(value.inputs ?? []);
  if (!Array.isArray(inputs)) return inputs;
  const outputPaths = parseOutputs(value.outputPaths);
  if (!Array.isArray(outputPaths)) return outputPaths;
  const limits = parseGuestLimits(value.limits);
  if (!('timeoutMs' in limits)) return limits;
  return {
    ok: true,
    request: {
      runId: value.runId,
      repositoryKind: 'admitted-fixture',
      fixtureKey: value.fixtureKey,
      expectedImageDigest: value.expectedImageDigest,
      command,
      inputs,
      outputPaths,
      limits,
    },
  };
}
