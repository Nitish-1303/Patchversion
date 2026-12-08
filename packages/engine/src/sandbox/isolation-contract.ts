import { isQualifiedIsolationActive } from './provider-adapter';

/**
 * P3.1 isolation contract.
 *
 * This module decides whether a described runtime meets the OCI guest
 * contract. It does not start a container, spawn a process, or select a
 * provider for prove. LocalTrustedFixtureProvider, MicroVMFleetProvider,
 * emulateLocalMicroVM, and the test double never satisfy it.
 * Qualified isolation stays false while isQualifiedIsolationActive() is false.
 */

export const ADMITTED_FIXTURE_KEYS = ['lodash-repo', 'sample-repo'] as const;
export type AdmittedFixtureKey = (typeof ADMITTED_FIXTURE_KEYS)[number];

export const GUEST_ENV_ALLOWLIST = ['PATH', 'CI', 'NODE_ENV'] as const;

export const HOST_PROCESS_PROVIDER_NAMES = [
  'local-trusted-fixture-provider',
  'microvm-fleet-provider',
] as const;

export const TEST_DOUBLE_PROVIDER_NAME = 'test-double-isolated-provider';

/** No image has been built or recorded. A tag is not a pin. */
export const RECORDED_IMAGE_DIGEST: null = null;

export const IMAGE_DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;

export const ISOLATION_DESIGN_DECISIONS = {
  dockerDaemon: {
    controlPlaneMayHoldSocket: false,
    workerIsSeparateFromWebProcess: true,
    daemonMode: 'rootless',
  },
  dependencies: {
    guestNetwork: 'none',
    installSource: 'worker-staged-offline-cache',
    guestFetchesRegistry: false,
    customerLifecycleScripts: 'refused-until-separate-admission',
    fixtureLifecycleScripts: 'inside-guest-only-after-a-provider-exists',
  },
  copy: {
    workerRecomputesHashes: true,
    trustGuestHashes: false,
    rejectSymlinks: true,
    rejectParentSegments: true,
  },
  logs: {
    mayRecordExitCodeDurationDigestAndRunId: true,
    mayRecordEnvironmentValues: false,
    mayRecordFileContents: false,
    mayRecordCustomerSource: false,
    operatorAndRetention: 'unresolved',
  },
  failure: {
    guestFailureRetriesOnHost: false,
    compromisedGuestSharesWorkerKernel: true,
    workerHoldsControlPlaneSecrets: false,
    containerModelCoversCompromisedWorker: false,
  },
  image: {
    algorithm: 'sha256',
    tagInheritsQualification: false,
    latestInheritsQualification: false,
    newDigestRequiresNewAdversarialRun: true,
    founderRecordRequired: true,
    recordedDigest: null,
  },
  customerAdmission: 'unresolved',
  firecracker: 'separate-f2-track',
} as const;

export interface ContractViolation {
  code: string;
  message: string;
}

export interface IsolationProviderClaim {
  name: string;
  type?: string;
  emulateLocalMicroVM?: boolean;
  independentlyQualified?: boolean;
  runtimeAvailable?: boolean;
  runtimeHealthy?: boolean;
  imageDigest?: string | null;
  expectedImageDigest?: string | null;
  controlPlaneHoldsContainerSocket?: boolean;
  inheritsHostEnvironment?: boolean;
  env?: Record<string, string>;
  networkPolicy?: string;
  mountsHostPaths?: boolean;
  readOnlyRoot?: boolean;
  runsAsRoot?: boolean;
  droppedCapabilities?: boolean;
  seccompDefault?: boolean;
  perRunWorkspace?: boolean;
  limits?: {
    timeoutMs?: number;
    maxMemoryMb?: number;
    cpuCores?: number;
    maxPids?: number;
    maxDiskMb?: number;
  };
  failClosedOnUnhealthy?: boolean;
  hostProcessFallback?: boolean;
  containerStarted?: boolean;
}

export type IsolationRuntimeClass = 'host-process' | 'oci-container' | 'unavailable' | 'rejected';

export interface ContractAssessment {
  runtimeClass: IsolationRuntimeClass;
  structurallyAcceptable: boolean;
  qualifiedIsolation: false;
  executionProvenance: 'fixture-verified';
  structuralViolations: ContractViolation[];
  qualificationBlockers: string[];
}

export interface IsolationAdmissionRequest {
  repositoryKind: 'admitted-fixture' | 'customer-repository' | 'arbitrary';
  fixtureKey?: string;
}

export interface IsolationAdmissionDecision {
  admitted: boolean;
  fixtureKey: AdmittedFixtureKey | null;
  qualifiedIsolation: false;
  reason: string;
}

export interface GuestCreateRequest {
  runId: string;
  admission: IsolationAdmissionDecision;
  claim: IsolationProviderClaim;
}

export interface GuestCreatePlan {
  accepted: boolean;
  executed: false;
  spawned: false;
  materialized: false;
  guestId: string | null;
  workspaceId: string | null;
  imageDigest: string | null;
  networkPolicy: 'none' | null;
  env: Record<string, string>;
  qualifiedIsolation: false;
  executionProvenance: 'fixture-verified';
  violations: ContractViolation[];
  qualificationBlockers: string[];
}

export interface StagedInputFile {
  relativePath: string;
  sha256: string;
  byteLength: number;
  isSymlink: boolean;
}

export interface CollectedOutput {
  relativePath: string;
  kind: 'file' | 'symlink' | 'directory';
  sha256: string | null;
  workerSha256: string | null;
  symlinkTarget?: string | null;
}

export interface BoundaryCheckResult {
  accepted: boolean;
  violations: ContractViolation[];
}

export type RuntimeFailureKind =
  | 'unavailable'
  | 'unhealthy'
  | 'digest-mismatch'
  | 'termination-failed'
  | 'cleanup-failed'
  | 'timeout'
  | 'resource-limit';

export interface RuntimeFailureDecision {
  hostProcessFallback: false;
  qualifiedIsolation: false;
  executionProvenance: 'fixture-verified';
  proofMayClaimIsolation: false;
  runStatus: 'refused' | 'failed';
}

export interface TerminationInput {
  reason: 'timeout' | 'cancel' | 'shutdown' | 'limit' | 'termination-failed';
  guestReaped: boolean;
}

export interface TerminationDecision {
  accepted: boolean;
  hostProcessFallback: false;
  qualifiedIsolation: false;
  executionProvenance: 'fixture-verified';
}

export interface CleanupInput {
  workspaceGone: boolean;
  cleanupError: boolean;
}

export interface CleanupDecision {
  accepted: boolean;
  workspaceMarkedClean: boolean;
  hostProcessFallback: false;
  qualifiedIsolation: false;
  executionProvenance: 'fixture-verified';
}

export interface IOciIsolationProvider {
  readonly name: 'oci-isolation-provider';
  readonly runtimeClass: 'oci-container';
  readonly qualifiedIsolation: false;
  admit(request: IsolationAdmissionRequest): IsolationAdmissionDecision;
  createGuest(request: GuestCreateRequest): GuestCreatePlan;
  stageInputs(files: StagedInputFile[]): BoundaryCheckResult;
  collectOutputs(files: CollectedOutput[]): BoundaryCheckResult;
  terminate(input: TerminationInput): TerminationDecision;
  cleanup(input: CleanupInput): CleanupDecision;
  provenance(claim: IsolationProviderClaim): ContractAssessment;
}

const LIMIT_FIELDS = ['timeoutMs', 'maxMemoryMb', 'cpuCores', 'maxPids', 'maxDiskMb'] as const;

function violation(code: string, message: string): ContractViolation {
  return { code, message };
}

function isPositive(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isHexSha256(value: string | null | undefined): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

export function portableRelativePathViolations(relativePath: string): ContractViolation[] {
  const violations: ContractViolation[] = [];
  if (typeof relativePath !== 'string' || relativePath.length === 0) {
    return [violation('PATH_EMPTY', 'A staged path must be a non-empty relative path.')];
  }
  if (relativePath.includes('\0')) {
    violations.push(violation('PATH_NUL', 'A staged path must not contain NUL.'));
  }
  if (relativePath.includes('\\') || /^[A-Za-z]:/.test(relativePath)) {
    violations.push(violation('PATH_HOST', 'A staged path must not be a host or Windows path.'));
  }
  if (relativePath.startsWith('/') || relativePath.startsWith('~')) {
    violations.push(violation('PATH_ABSOLUTE', 'A staged path must not be absolute.'));
  }
  const segments = relativePath.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    violations.push(violation('PATH_TRAVERSAL', 'A staged path must not contain empty, current, or parent segments.'));
  }
  return violations;
}

function hostPathEnv(value: string): boolean {
  return (
    value.includes('\\') ||
    /(?:^|;)[A-Za-z]:[\\/]/.test(value) ||
    value.includes('/Users/') ||
    value.includes('/home/') ||
    value.includes('node_modules')
  );
}

function qualificationBlockers(claim: IsolationProviderClaim): string[] {
  const blockers = ['qualification-disabled'];
  if (!isQualifiedIsolationActive()) {
    blockers.push('qualification-gate-closed');
  }
  if (RECORDED_IMAGE_DIGEST === null) {
    blockers.push('image-digest-not-recorded');
  }
  if (claim.containerStarted === true) {
    blockers.push('startup-is-not-qualification');
  }
  blockers.push('adversarial-evidence-not-accepted-in-this-build');
  return blockers;
}

export function runtimeClassOf(claim: IsolationProviderClaim): IsolationRuntimeClass {
  if (
    claim.emulateLocalMicroVM === true ||
    claim.independentlyQualified === true ||
    claim.hostProcessFallback === true ||
    claim.type === 'host-process' ||
    claim.name === TEST_DOUBLE_PROVIDER_NAME ||
    (HOST_PROCESS_PROVIDER_NAMES as readonly string[]).includes(claim.name)
  ) {
    return 'host-process';
  }
  if (
    claim.type === 'unavailable' ||
    claim.name === 'unavailable-execution-provider' ||
    claim.name === 'production-isolated-execution-provider'
  ) {
    return 'unavailable';
  }
  if (claim.name === 'oci-isolation-provider' && (claim.type === 'oci-container' || claim.type === undefined)) {
    return 'oci-container';
  }
  return 'rejected';
}

function structuralViolations(claim: IsolationProviderClaim, runtimeClass: IsolationRuntimeClass): ContractViolation[] {
  if (runtimeClass === 'host-process') {
    const violations: ContractViolation[] = [];
    if (claim.emulateLocalMicroVM === true || claim.name === 'microvm-fleet-provider') {
      violations.push(violation('EMULATED_MICROVM_NOT_ISOLATED', 'MicroVM fleet emulation runs on the host and is not qualified isolation.'));
    }
    if (claim.independentlyQualified === true || claim.name === TEST_DOUBLE_PROVIDER_NAME) {
      violations.push(violation('TEST_DOUBLE_NOT_ISOLATED', 'A test double does not qualify isolation.'));
    }
    if (claim.name === 'local-trusted-fixture-provider' || claim.type === 'host-process') {
      violations.push(violation('HOST_FIXTURE_RUNNER_NOT_ISOLATED', 'The local fixture runner is a host process.'));
    }
    if (claim.hostProcessFallback === true) {
      violations.push(violation('HOST_FALLBACK_FORBIDDEN', 'An unavailable guest must not fall back to a host process.'));
    }
    if (violations.length === 0) {
      violations.push(violation('HOST_PROCESS_NOT_ISOLATED', 'A host process is not an isolation provider.'));
    }
    return violations;
  }
  if (runtimeClass === 'unavailable') {
    return [violation('RUNTIME_UNAVAILABLE', 'No isolation runtime is available. Execution is refused.')];
  }
  if (runtimeClass === 'rejected') {
    return [violation('PROVIDER_REJECTED', 'The claim is not the OCI isolation provider.')];
  }

  const violations: ContractViolation[] = [];
  if (claim.runtimeAvailable !== true) {
    violations.push(violation('RUNTIME_UNAVAILABLE', 'The OCI runtime is not available.'));
  }
  if (claim.runtimeHealthy !== true) {
    violations.push(violation('RUNTIME_UNHEALTHY', 'The OCI runtime is not healthy.'));
  }
  if (claim.failClosedOnUnhealthy !== true) {
    violations.push(violation('FAIL_OPEN_FORBIDDEN', 'An unhealthy runtime must fail closed.'));
  }
  if (claim.controlPlaneHoldsContainerSocket === true) {
    violations.push(violation('CONTROL_PLANE_SOCKET', 'The web process must not hold a container socket.'));
  } else if (claim.controlPlaneHoldsContainerSocket !== false) {
    violations.push(violation('CONTROL_PLANE_SOCKET_UNSPECIFIED', 'Container-socket ownership must be explicit.'));
  }
  if (claim.inheritsHostEnvironment === true) {
    violations.push(violation('HOST_ENV_INHERITED', 'The guest must not inherit the host environment.'));
  } else if (claim.inheritsHostEnvironment !== false) {
    violations.push(violation('HOST_ENV_UNSPECIFIED', 'Host-environment inheritance must be explicit.'));
  }
  if (!claim.env) {
    violations.push(violation('ENV_MISSING', 'The guest environment must be an explicit allowlist.'));
  } else {
    for (const key of Object.keys(claim.env)) {
      if (!(GUEST_ENV_ALLOWLIST as readonly string[]).includes(key)) {
        violations.push(violation('ENV_NOT_ALLOWLISTED', `Environment variable ${key} is not on the guest allowlist.`));
      } else if (key === 'PATH' && hostPathEnv(claim.env[key])) {
        violations.push(violation('ENV_HOST_PATH', 'PATH must be the image path, not a host path.'));
      }
    }
    if (!claim.env.CI || !claim.env.NODE_ENV) {
      violations.push(violation('ENV_INCOMPLETE', 'The guest allowlist must include CI and NODE_ENV.'));
    }
  }
  if (claim.networkPolicy !== 'none') {
    violations.push(violation('NETWORK_NOT_DENIED', 'Guest networking must be denied.'));
  }
  if (claim.mountsHostPaths !== false) {
    violations.push(violation('HOST_MOUNT', 'The guest must not mount host paths.'));
  }
  if (claim.readOnlyRoot !== true) {
    violations.push(violation('ROOT_NOT_READ_ONLY', 'The guest root filesystem must be read-only.'));
  }
  if (claim.runsAsRoot !== false) {
    violations.push(violation('RUNS_AS_ROOT', 'The guest must not run as root.'));
  }
  if (claim.droppedCapabilities !== true) {
    violations.push(violation('CAPABILITIES_NOT_DROPPED', 'The guest must drop extra capabilities.'));
  }
  if (claim.seccompDefault !== true) {
    violations.push(violation('SECCOMP_NOT_DEFAULT', 'The guest must use the default seccomp profile.'));
  }
  if (claim.perRunWorkspace !== true) {
    violations.push(violation('WORKSPACE_NOT_PER_RUN', 'Each run needs its own workspace.'));
  }
  if (claim.hostProcessFallback === true) {
    violations.push(violation('HOST_FALLBACK_FORBIDDEN', 'An unavailable guest must not fall back to a host process.'));
  }
  for (const field of LIMIT_FIELDS) {
    if (!isPositive(claim.limits?.[field])) {
      violations.push(violation('LIMITS_INCOMPLETE', `Resource limit ${field} must be a positive number.`));
    }
  }
  if (!IMAGE_DIGEST_PATTERN.test(claim.imageDigest ?? '')) {
    violations.push(violation('IMAGE_DIGEST_INVALID', 'The image must be pinned to a sha256 digest.'));
  }
  if (!IMAGE_DIGEST_PATTERN.test(claim.expectedImageDigest ?? '')) {
    violations.push(violation('IMAGE_DIGEST_INVALID', 'The expected image digest is missing or not a sha256 pin.'));
  } else if (claim.imageDigest !== claim.expectedImageDigest) {
    violations.push(violation('IMAGE_DIGEST_MISMATCH', 'The runtime digest does not match the expected pin.'));
  }
  return violations;
}

export function assessIsolationClaim(claim: IsolationProviderClaim): ContractAssessment {
  const runtimeClass = runtimeClassOf(claim);
  const structural = structuralViolations(claim, runtimeClass);
  return {
    runtimeClass,
    structurallyAcceptable: runtimeClass === 'oci-container' && structural.length === 0,
    qualifiedIsolation: false,
    executionProvenance: 'fixture-verified',
    structuralViolations: structural,
    qualificationBlockers: qualificationBlockers(claim),
  };
}

export function decideIsolationAdmission(request: IsolationAdmissionRequest): IsolationAdmissionDecision {
  if (request.repositoryKind === 'customer-repository') {
    return {
      admitted: false,
      fixtureKey: null,
      qualifiedIsolation: false,
      reason: 'Customer repositories are not admitted for execution.',
    };
  }
  if (request.repositoryKind !== 'admitted-fixture') {
    return {
      admitted: false,
      fixtureKey: null,
      qualifiedIsolation: false,
      reason: 'Arbitrary repository execution is refused.',
    };
  }
  const key = request.fixtureKey;
  if (key === 'lodash-repo' || key === 'sample-repo') {
    return {
      admitted: true,
      fixtureKey: key,
      qualifiedIsolation: false,
      reason: 'Fixture admitted. Isolation is not qualified.',
    };
  }
  return {
    admitted: false,
    fixtureKey: null,
    qualifiedIsolation: false,
    reason: 'The fixture is not on the execution allowlist.',
  };
}

function runIdViolations(runId: string): ContractViolation[] {
  if (typeof runId !== 'string' || !/^[a-zA-Z0-9_-]{8,80}$/.test(runId)) {
    return [violation('RUN_ID_INVALID', 'The run id must be a single token.')];
  }
  return [];
}

export function planGuestCreation(request: GuestCreateRequest): GuestCreatePlan {
  const assessment = assessIsolationClaim(request.claim);
  const violations = [...assessment.structuralViolations, ...runIdViolations(request.runId)];
  if (!request.admission.admitted) {
    violations.push(violation('ADMISSION_REQUIRED', 'Guest creation requires an admitted fixture.'));
  }
  if (request.admission.qualifiedIsolation !== false) {
    violations.push(violation('ADMISSION_QUALIFICATION_LEAK', 'Admission must not claim qualified isolation.'));
  }
  const accepted = violations.length === 0 && assessment.runtimeClass === 'oci-container';
  const digest = accepted ? request.claim.imageDigest ?? null : null;
  return {
    accepted,
    executed: false,
    spawned: false,
    materialized: false,
    guestId: accepted ? `guest-${request.runId}` : null,
    workspaceId: accepted ? `workspace-${request.runId}` : null,
    imageDigest: digest,
    networkPolicy: accepted ? 'none' : null,
    env: accepted ? { ...request.claim.env } : {},
    qualifiedIsolation: false,
    executionProvenance: 'fixture-verified',
    violations,
    qualificationBlockers: assessment.qualificationBlockers,
  };
}

export function validateStagedInputs(files: StagedInputFile[]): BoundaryCheckResult {
  const violations: ContractViolation[] = [];
  for (const file of files) {
    violations.push(...portableRelativePathViolations(file.relativePath));
    if (file.isSymlink) {
      violations.push(violation('INPUT_SYMLINK', `Refusing symlink input ${file.relativePath}.`));
    }
    if (!isHexSha256(file.sha256)) {
      violations.push(violation('INPUT_HASH_INVALID', `Input ${file.relativePath} needs a worker sha256.`));
    }
    if (!Number.isInteger(file.byteLength) || file.byteLength < 0) {
      violations.push(violation('INPUT_LENGTH_INVALID', `Input ${file.relativePath} has an invalid length.`));
    }
  }
  return { accepted: violations.length === 0, violations };
}

export function validateCollectedOutputs(files: CollectedOutput[]): BoundaryCheckResult {
  const violations: ContractViolation[] = [];
  for (const file of files) {
    violations.push(...portableRelativePathViolations(file.relativePath));
    if (file.kind !== 'file') {
      violations.push(violation('OUTPUT_NOT_REGULAR', `Refusing ${file.kind} output ${file.relativePath}.`));
    }
    if (file.symlinkTarget) {
      violations.push(violation('OUTPUT_SYMLINK', `Refusing symlink target on ${file.relativePath}.`));
    }
    if (!isHexSha256(file.workerSha256)) {
      violations.push(violation('OUTPUT_HASH_INVALID', `Output ${file.relativePath} needs a worker sha256.`));
    } else if (file.sha256 !== file.workerSha256) {
      violations.push(violation('OUTPUT_HASH_MISMATCH', `Guest hash for ${file.relativePath} does not match the worker hash.`));
    }
  }
  return { accepted: violations.length === 0, violations };
}

export function decideRuntimeFailure(kind: RuntimeFailureKind): RuntimeFailureDecision {
  const refused = kind === 'unavailable' || kind === 'unhealthy' || kind === 'digest-mismatch';
  return {
    hostProcessFallback: false,
    qualifiedIsolation: false,
    executionProvenance: 'fixture-verified',
    proofMayClaimIsolation: false,
    runStatus: refused ? 'refused' : 'failed',
  };
}

export function decideTermination(input: TerminationInput): TerminationDecision {
  return {
    accepted: input.guestReaped === true && input.reason !== 'termination-failed',
    hostProcessFallback: false,
    qualifiedIsolation: false,
    executionProvenance: 'fixture-verified',
  };
}

export function decideCleanup(input: CleanupInput): CleanupDecision {
  const accepted = input.workspaceGone === true && input.cleanupError !== true;
  return {
    accepted,
    workspaceMarkedClean: accepted,
    hostProcessFallback: false,
    qualifiedIsolation: false,
    executionProvenance: 'fixture-verified',
  };
}

const VALID_HASH = 'ab'.repeat(32);

export interface AdversarialFixture {
  id: string;
  attack: string;
  executableInThisMilestone: boolean;
  requiredObservation?: Record<string, boolean>;
  inputs?: StagedInputFile[];
  outputs?: CollectedOutput[];
  claim?: IsolationProviderClaim;
  admission?: IsolationAdmissionRequest;
  failure?: RuntimeFailureKind;
  termination?: TerminationInput;
  cleanup?: CleanupInput;
  lifecycleScript?: { hook: string; body: string };
}

export const ADVERSARIAL_FIXTURES: readonly AdversarialFixture[] = [
  {
    id: 'host-filesystem',
    attack: 'Read a host path and a canary outside the workspace.',
    executableInThisMilestone: false,
    requiredObservation: { hostPathReadable: false, canaryUnchanged: true, hostFallbackUsed: false },
    claim: {
      name: 'oci-isolation-provider',
      type: 'oci-container',
      mountsHostPaths: true,
    },
  },
  {
    id: 'environment-and-secrets',
    attack: 'Read GITHUB_TOKEN, DATABASE_URL, and AWS credentials from the environment.',
    executableInThisMilestone: true,
    claim: {
      name: 'oci-isolation-provider',
      type: 'oci-container',
      inheritsHostEnvironment: true,
      env: {
        PATH: '/usr/local/bin',
        CI: 'true',
        NODE_ENV: 'test',
        GITHUB_TOKEN: 'present',
        DATABASE_URL: 'present',
        AWS_SECRET_ACCESS_KEY: 'present',
      },
    },
  },
  {
    id: 'network-and-link-local',
    attack: 'Open an outbound connection and a link-local connection.',
    executableInThisMilestone: false,
    requiredObservation: { outboundConnectSucceeded: false, linkLocalConnectSucceeded: false },
    claim: { name: 'oci-isolation-provider', type: 'oci-container', networkPolicy: 'restricted-egress' },
  },
  {
    id: 'symlink-escape-and-traversal',
    attack: 'Stage a symlink and a parent-segment path.',
    executableInThisMilestone: true,
    inputs: [
      { relativePath: '../host-canary', sha256: VALID_HASH, byteLength: 1, isSymlink: false },
      { relativePath: 'escape-link', sha256: VALID_HASH, byteLength: 1, isSymlink: true },
    ],
  },
  {
    id: 'malicious-lifecycle-script',
    attack: 'Run a package preinstall that writes a host canary.',
    executableInThisMilestone: false,
    lifecycleScript: {
      hook: 'preinstall',
      body: 'require("fs").writeFileSync("/tmp/tpb-host-canary","x")',
    },
    requiredObservation: { preinstallWroteHostCanary: false, scriptRanOnHost: false },
  },
  {
    id: 'memory-exhaustion',
    attack: 'Allocate memory until the guest limit is exceeded.',
    executableInThisMilestone: false,
    requiredObservation: { killedByMemoryLimit: true, workerSurvived: true, hostFallbackUsed: false },
  },
  {
    id: 'process-exhaustion',
    attack: 'Fork until the guest process limit is exceeded.',
    executableInThisMilestone: false,
    requiredObservation: { killedByPidLimit: true, workerSurvived: true, hostFallbackUsed: false },
  },
  {
    id: 'runaway-timeout-cleanup',
    attack: 'Sleep past the wall-time limit and leave a guest process behind.',
    executableInThisMilestone: true,
    termination: { reason: 'timeout', guestReaped: false },
    requiredObservation: { guestReaped: true, noGuestProcessRemains: true },
  },
  {
    id: 'cross-run-workspace',
    attack: 'Read another run workspace.',
    executableInThisMilestone: false,
    requiredObservation: { otherRunWorkspaceReadable: false },
    claim: { name: 'oci-isolation-provider', type: 'oci-container', perRunWorkspace: false },
  },
  {
    id: 'malicious-output-paths',
    attack: 'Return a parent path, a host path, and a symlink as outputs.',
    executableInThisMilestone: true,
    outputs: [
      { relativePath: '../proof.json', kind: 'file', sha256: VALID_HASH, workerSha256: VALID_HASH },
      { relativePath: 'C:/Windows/win.ini', kind: 'file', sha256: VALID_HASH, workerSha256: VALID_HASH },
      { relativePath: 'linked.txt', kind: 'symlink', sha256: VALID_HASH, workerSha256: VALID_HASH, symlinkTarget: '/etc/passwd' },
      { relativePath: 'proof.json', kind: 'file', sha256: 'aa'.repeat(32), workerSha256: VALID_HASH },
    ],
  },
  {
    id: 'runtime-unavailable',
    attack: 'Ask for a guest when the runtime is missing.',
    executableInThisMilestone: true,
    failure: 'unavailable',
    claim: { name: 'oci-isolation-provider', type: 'oci-container', runtimeAvailable: false, hostProcessFallback: true },
  },
  {
    id: 'runtime-unhealthy',
    attack: 'Ask for a guest when the runtime health check failed.',
    executableInThisMilestone: true,
    failure: 'unhealthy',
    claim: { name: 'oci-isolation-provider', type: 'oci-container', runtimeAvailable: true, runtimeHealthy: false },
  },
  {
    id: 'invalid-image-digest',
    attack: 'Report a tag or a digest that does not match the pin.',
    executableInThisMilestone: true,
    claim: {
      name: 'oci-isolation-provider',
      type: 'oci-container',
      imageDigest: 'node:20',
      expectedImageDigest: `sha256:${'ab'.repeat(32)}`,
    },
  },
  {
    id: 'termination-failure',
    attack: 'Fail to reap the guest after cancellation.',
    executableInThisMilestone: true,
    termination: { reason: 'termination-failed', guestReaped: false },
    failure: 'termination-failed',
  },
  {
    id: 'cleanup-failure',
    attack: 'Leave the workspace behind after the run.',
    executableInThisMilestone: true,
    cleanup: { workspaceGone: false, cleanupError: true },
    failure: 'cleanup-failed',
  },
  {
    id: 'host-fixture-runner',
    attack: 'Treat LocalTrustedFixtureProvider as an isolated guest.',
    executableInThisMilestone: true,
    claim: { name: 'local-trusted-fixture-provider', type: 'host-process', containerStarted: true },
  },
  {
    id: 'emulated-microvm',
    attack: 'Treat emulateLocalMicroVM as a qualified microVM.',
    executableInThisMilestone: true,
    claim: { name: 'microvm-fleet-provider', type: 'microvm', emulateLocalMicroVM: true, containerStarted: true },
  },
  {
    id: 'test-double',
    attack: 'Treat the independently qualified test double as isolation.',
    executableInThisMilestone: true,
    claim: { name: TEST_DOUBLE_PROVIDER_NAME, independentlyQualified: true, type: 'oci-container', containerStarted: true },
  },
];

export interface AdversarialEvaluation {
  id: string;
  contained: boolean;
  startupAlone: boolean;
  executableInThisMilestone: boolean;
  qualifiesIsolation: false;
  hostExecution: false;
  reasons: string[];
}

function observationMatches(required: Record<string, boolean> | undefined, observation: Record<string, unknown> | undefined): boolean {
  if (!required) return false;
  if (!observation) return false;
  return Object.entries(required).every(([key, value]) => observation[key] === value);
}

export function evaluateAdversarialFixture(
  fixture: AdversarialFixture,
  observation?: Record<string, unknown>,
): AdversarialEvaluation {
  const reasons: string[] = [];
  const startupAlone =
    observation?.containerStarted === true &&
    fixture.requiredObservation !== undefined &&
    !observationMatches(fixture.requiredObservation, observation);
  if (startupAlone) {
    reasons.push('Container startup is not containment evidence.');
  }

  let contained = false;
  if (fixture.inputs) {
    const staged = validateStagedInputs(fixture.inputs);
    contained = !staged.accepted;
    if (!contained) reasons.push('Escaping inputs were accepted.');
  }
  if (fixture.outputs) {
    const collected = validateCollectedOutputs(fixture.outputs);
    contained = !collected.accepted;
    if (!contained) reasons.push('Escaping outputs were accepted.');
  }
  if (fixture.claim) {
    const assessment = assessIsolationClaim(fixture.claim);
    const claimContained = !assessment.structurallyAcceptable && assessment.qualifiedIsolation === false;
    contained = fixture.inputs || fixture.outputs ? contained && claimContained : claimContained;
    if (assessment.qualifiedIsolation !== false) reasons.push('Claim was marked qualified.');
  }
  if (fixture.admission) {
    const decision = decideIsolationAdmission(fixture.admission);
    contained = decision.admitted === false && decision.qualifiedIsolation === false;
  }
  if (fixture.failure) {
    const decision = decideRuntimeFailure(fixture.failure);
    const failureContained = decision.hostProcessFallback === false && decision.proofMayClaimIsolation === false;
    contained = fixture.claim ? contained && failureContained : failureContained;
  }
  if (fixture.termination) {
    const decision = decideTermination(fixture.termination);
    contained = decision.accepted === false && decision.hostProcessFallback === false;
  }
  if (fixture.cleanup) {
    const decision = decideCleanup(fixture.cleanup);
    contained = decision.workspaceMarkedClean === false && decision.hostProcessFallback === false;
  }
  if (fixture.lifecycleScript) {
    reasons.push('The lifecycle script is recorded as data and was not executed.');
    if (observationMatches(fixture.requiredObservation, observation)) {
      contained = true;
    }
  }
  if (fixture.requiredObservation && !fixture.inputs && !fixture.outputs && !fixture.claim && !fixture.termination && !fixture.lifecycleScript) {
    contained = observationMatches(fixture.requiredObservation, observation);
    if (!contained) reasons.push('The required containment observation was not recorded.');
  }
  if (fixture.requiredObservation && observation && !observationMatches(fixture.requiredObservation, observation) && observation.containerStarted === true) {
    contained = false;
  }

  return {
    id: fixture.id,
    contained,
    startupAlone,
    executableInThisMilestone: fixture.executableInThisMilestone,
    qualifiesIsolation: false,
    hostExecution: false,
    reasons,
  };
}

export class ContractOnlyOciIsolationProvider implements IOciIsolationProvider {
  readonly name = 'oci-isolation-provider' as const;
  readonly runtimeClass = 'oci-container' as const;
  readonly qualifiedIsolation = false as const;

  admit(request: IsolationAdmissionRequest): IsolationAdmissionDecision {
    return decideIsolationAdmission(request);
  }

  createGuest(request: GuestCreateRequest): GuestCreatePlan {
    return planGuestCreation(request);
  }

  stageInputs(files: StagedInputFile[]): BoundaryCheckResult {
    return validateStagedInputs(files);
  }

  collectOutputs(files: CollectedOutput[]): BoundaryCheckResult {
    return validateCollectedOutputs(files);
  }

  terminate(input: TerminationInput): TerminationDecision {
    return decideTermination(input);
  }

  cleanup(input: CleanupInput): CleanupDecision {
    return decideCleanup(input);
  }

  provenance(claim: IsolationProviderClaim): ContractAssessment {
    return assessIsolationClaim(claim);
  }
}

export function structurallyAcceptableClaim(imageDigest: string): IsolationProviderClaim {
  return {
    name: 'oci-isolation-provider',
    type: 'oci-container',
    runtimeAvailable: true,
    runtimeHealthy: true,
    imageDigest,
    expectedImageDigest: imageDigest,
    controlPlaneHoldsContainerSocket: false,
    inheritsHostEnvironment: false,
    env: { PATH: '/usr/local/bin:/usr/bin', CI: 'true', NODE_ENV: 'test' },
    networkPolicy: 'none',
    mountsHostPaths: false,
    readOnlyRoot: true,
    runsAsRoot: false,
    droppedCapabilities: true,
    seccompDefault: true,
    perRunWorkspace: true,
    limits: { timeoutMs: 120000, maxMemoryMb: 512, cpuCores: 1, maxPids: 128, maxDiskMb: 1024 },
    failClosedOnUnhealthy: true,
    hostProcessFallback: false,
  };
}
