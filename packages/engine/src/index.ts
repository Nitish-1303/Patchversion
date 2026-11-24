export { PatchversionEngine } from './engine';
export { WebhookReceiver } from './webhook-receiver';
export { type EngineConfig, loadConfig } from './config';
export { StateStore } from './state/store';
export { NpmWatcher } from './watcher/npm-watcher';
export {
  type IProviderAdapter,
  ProviderRegistry,
  NpmProviderAdapter,
  StripeApiProviderAdapter,
} from './watcher/provider-adapter';
export { ContractProber } from './probes/contract-probe';
export { UsageMapper } from './usage-map/mapper';
export { analyzeImpact } from './break-detector/impact-analyzer';
export { classifyChange } from './break-detector/classifier';
export { SandboxRunner, normalizeRepoRelativePath } from './sandbox/runner';
export { FixGenerator } from './fix-generator/generator';
export { PRBot } from './pr-bot/bot';
export {
  generatePrIdentityMarker,
  parsePrIdentityMarkers,
  embedPrIdentityMarker,
  verifyCandidatePrIdentity,
  selectAdoptablePr,
  PrIdentityMismatchError,
} from './pr-bot/identity-marker';
export type {
  PrIdentityMarkerParts,
  PrIdentityFailureReason,
  PrIdentityVerificationInput,
  PrIdentityVerificationResult,
} from './pr-bot/identity-marker';
export {
  GitHubPullRequestLookupError,
  parseGitHubNextLink,
  PULL_REQUEST_LOOKUP_MAX_PAGES,
  PULL_REQUEST_LOOKUP_PER_PAGE,
} from './github/client';
export type {
  PullRequestLookupResult,
  PullRequestLookupFailureReason,
  CreatePullRequestIdentityContext,
} from './github/client';
export { PatchversionDatabase } from './db/database';
export { PostgresStore } from './db/postgres-store';
export type { IPersistenceStore } from './db/store-interface';
export { migrateJsonToPostgres } from './db/migrator';
export {
  runMigrations,
  getMigrationStatus,
  verifySchemaIntegrity,
  type MigrationReport,
  type MigrationStatusReport,
  type SchemaIntegrityReport,
  MIGRATION_ADVISORY_LOCK_ID,
  CANONICAL_TABLES,
} from './db/migration-runner';
export { GitHubClient } from './github/client';
export {
  verifyGitHubWebhookSignature,
  type WebhookVerificationResult,
} from './github/webhook-verifier';
export {
  type GitHubTransport,
  NetworkGitHubTransport,
  OfflineMockTransport,
  UnhandledMockRequestError,
  GitHubAppNotConfiguredError,
  RepositoryTreeTruncatedError,
  type MockHandler,
} from './github/transport';
export { IsolatedRunner } from './sandbox/isolated-runner';
export {
  type IExecutionProvider,
  type IDisposableWorkspace,
  type WorkspaceProvisionOptions,
  type WorkspaceRepositoryInput,
  type WorkspaceDependencyInput,
  type WorkspaceCommand,
  type WorkspaceExecutionResult,
  type IsolationResourceLimits,
  type IsolationNetworkPolicy,
  type IsolationEnvironment,
  DEFAULT_ISOLATION_LIMITS,
  DEFAULT_SECRET_EXCLUSION_PATTERNS,
  IsolationProviderUnavailableError,
  IsolationSecurityViolationError,
  IsolationResourceExceededError,
  UnavailableExecutionProvider,
  type ExecutionJob,
  type JobSubmissionResult,
  type ExecutionJobStatus,
  type ExecutionArtifacts,
  type IExecutionJobProvider,
  createJobSignature,
  verifyJobSignature,
  createArtifactsSignature,
  verifyArtifactsSignature,
  parseRequiredTenantId,
  parseRequiredJobId,
  executionJobStorageKey,
  ExpiringNonceStore,
  LocalTrustedFixtureProvider,
  ProductionIsolatedExecutionProvider,
} from './sandbox/execution-provider';
export {
  LIFECYCLE_CAPABILITY_HEADER,
  LIFECYCLE_CAPABILITY_ISSUER,
  LIFECYCLE_CAPABILITY_AUDIENCE,
  createLifecycleCapability,
  verifyLifecycleCapability,
  lifecycleCapabilityHeaders,
  type LifecycleOp,
  type LifecycleCapabilityClaims,
} from './sandbox/lifecycle-capability';
export {
  MemoryLifecycleReplayStore,
  PostgresLifecycleReplayStore,
  createWorkerReplayStoreFromEnv,
  LifecycleReplayStoreUnavailableError,
  type ILifecycleReplayStore,
  type LifecycleReplayRecord,
} from './sandbox/lifecycle-replay-store';
export {
  MicroVMFleetProvider,
  type MicroVMFleetConfig,
  type MicroVMFleetHealth,
  type MicroVMInstance,
  MicroVMFleetUnavailableError,
} from './sandbox/microvm-fleet-provider';
export {
  resolveExecutionProvider,
  isQualifiedIsolationActive,
  isIndependentlyQualifiedIsolation,
  assertStrongSigningSecret,
  FORBIDDEN_DEFAULT_FLEET_SECRETS,
  TEST_DOUBLE_ISOLATED_PROVIDER_NAME,
  type ResolveProviderOptions,
} from './sandbox/provider-adapter';
export { WorkflowOrchestrator } from './jobs/orchestrator';
export {
  EvidenceBundleManager,
  type EvidenceManifest,
  type EvidenceArtifactChecksum,
  type BundleValidationResult,
} from './evidence/evidence-bundle';
export {
  ReadinessEvaluator,
  type ReadinessState,
  type ReadinessGateResult,
  type ReadinessReport,
  type ReadinessContext,
} from './readiness/readiness-evaluator';
export {
  RepositoryScanner,
  buildDependencyMap,
  detectFrameworks,
  classifyFrameworkRole,
  parsePackageLock,
  parseYarnLock,
  parsePnpmLock,
  parsePnpmWorkspace,
  assertSafePath,
  assertSafeSymlink,
  ScanBudget,
  ScannerSecurityError,
  DEFAULT_SCAN_LIMITS,
  createBundledDemoFileProvider,
  DEMO_REPO_FILES,
  type IRepositoryFileProvider,
  type ScannerOptions,
  type BuildDependencyMapOptions,
  type BuiltDependencyMapResult,
  type FrameworkDetection,
  type ParsedLockfile,
  type ParsedLockfilePackage,
} from './scanner';
export {
  generateOAuthStateToken,
  hashOAuthStateToken,
  timingSafeEqualString,
  oauthStateCookieOptions,
  resolvePublicBaseUrl,
  buildGitHubOAuthCallbackUrl,
  buildDashboardUrl,
  isAllowedOAuthCallbackUrl,
  oauthStateExpiresAt,
  isOAuthStateExpired,
  GITHUB_OAUTH_STATE_COOKIE,
  GITHUB_OAUTH_STATE_TTL_SECONDS,
  GITHUB_OAUTH_STATE_BYTES,
} from './github/oauth-security';
export {
  RepositoryAuthorizationError,
  authorizeTenantRepository,
  installationCanCreatePullRequests,
  installationCanReadContents,
} from './github/repository-authorization';
export {
  ALLOWED_GITHUB_WEBHOOK_EVENTS,
  WEBHOOK_REPLAY_WINDOW_MS,
  WEBHOOK_PROCESSING_RETRY_AFTER_MS,
  WEBHOOK_PAYLOAD_HASH_PREFIX,
  isAllowedGitHubWebhookEvent,
  extractWebhookEventTime,
  isWebhookReplayOutsideWindow,
  isOutOfOrderWebhookEvent,
  webhookInstallationId,
  hashGitHubWebhookPayload,
  encodeGitHubWebhookDeliverySignature,
  extractGitHubWebhookPayloadHash,
} from './github/webhook-security';
export {
  processVerifiedGitHubWebhook,
  type WebhookProcessResult,
} from './github/webhook-processor';
export {
  GITHUB_WEBHOOK_PATH,
  GITHUB_WEBHOOK_MAX_BODY_BYTES,
  handleGitHubWebhookHttp,
  type GitHubWebhookHttpHeaders,
  type GitHubWebhookHttpResult,
} from './github/webhook-http-handler';
export {
  MigrationRuleRegistry,
  defaultMigrationRegistry,
  discoverSupportedMigrations,
  LodashMethodRenameRule,
  MockpayPaymentMethodRule,
  type IMigrationRule,
  type MigrationPrecondition,
  type MigrationResult,
  type MigrationContext,
} from './migration';
export {
  applyUnifiedDiffToContents,
  listPathsInUnifiedDiff,
} from './github/patch-commit';
export {
  assertMonthlyPrQuotaAvailable,
  monthlyPrQuotaForPlan,
  startOfUtcMonth,
  nextUtcMonthStart,
  resolvePullRequestBillingPeriodStart,
  classifyDeliveryQuotaEligibility,
  verifyPostClaimQuotaAuthorization,
  QuotaExceededError,
  MONTHLY_PR_QUOTA_BY_PLAN,
  type TenantPlan,
  type MonthlyQuotaUsage,
  type ActivePatchQuotaReservation,
  type DeliveryClaimSnapshot,
  type DeliveryOperationQuotaSnapshot,
  type DeliveryQuotaEligibility,
  type DeliveryQuotaState,
  type ClassifyDeliveryQuotaEligibilityInput,
  type PostClaimAuthorizationContext,
  type DeliveryAuthorizationOutcome,
} from './billing/quota';
export {
  PatchPrConflictError,
  DeliveryReservationInvariantError,
  type DeliveryReservationInvariantReason,
} from './jobs/delivery-errors';
