import {
  Tenant,
  User,
  Session,
  InstallationRecord,
  RepositoryRecord,
  JobRecord,
  JobType,
  FindingRecord,
  PatchRecord,
  ValidationRecord,
  ApprovalRecord,
  PullRequestRecord,
  WatchTargetRecord,
  InstallationOnboardingState,
  DeliveryClaimRecord,
  DeliveryOperationRecord,
  RepositoryScanResult,
} from '@patchversion/shared';
import type {
  AcquireDeliveryOperationLeaseInput,
  BeginCreatingPrPhaseInput,
  BeginCreatingPrPhaseResult,
  EnsureDeliveryOperationInput,
  TransitionDeliveryOperationInput,
} from './delivery-operation';
import type {
  DeliveryQuotaState,
  MonthlyQuotaUsage,
} from '../billing/quota';

export interface IPersistenceStore {
  // Lifecycle
  close?(): Promise<void>;
  getDataDir?(): string;

  // Tenants & Users
  createTenant(name: string, id?: string): Promise<Tenant> | Tenant;
  getTenant(id: string): Promise<Tenant | null> | Tenant | null;
  getTenantBySubscriptionId?(subscriptionId: string): Promise<Tenant | null> | Tenant | null;
  updateTenantPlan(
    tenantId: string,
    plan: 'developer' | 'repository' | 'organization' | 'enterprise',
    subscriptionId?: string,
    subscriptionStatus?: string,
  ): Promise<Tenant | null> | Tenant | null;
  getMonthlyPullRequestCount?(
    tenantId: string,
    sinceDate: Date,
  ): Promise<number> | number;
  getMonthlyQuotaUsage?(
    tenantId: string,
    now?: Date,
  ): Promise<MonthlyQuotaUsage> | MonthlyQuotaUsage;
  getDeliveryQuotaState?(
    tenantId: string,
    patchId: string,
  ): Promise<DeliveryQuotaState> | DeliveryQuotaState;
  createUser(
    tenantId: string,
    email: string,
    role?: 'owner' | 'admin' | 'member' | 'reviewer',
    githubLogin?: string,
    githubUserId?: string,
    id?: string,
    passwordHash?: string,
  ): Promise<User> | User;
  getUser(id: string): Promise<User | null> | User | null;
  getUserByEmail(email: string): Promise<User | null> | User | null;
  getUserByGithubUserId?(githubUserId: string): Promise<User | null> | User | null;
  linkGithubAccount(userId: string, githubLogin: string, githubUserId: string): Promise<User> | User;

  // Sessions & Revocation
  createSession(userId: string, expiresInHours?: number): Promise<Session> | Session;
  getSession(token: string): Promise<Session | null> | Session | null;
  revokeSession(token: string): Promise<boolean> | boolean;
  isSessionRevoked(sessionId: string): Promise<boolean> | boolean;

  // Installations & Repositories
  saveInstallation(
    tenantId: string,
    githubInstallationId: number,
    accountLogin: string,
    accountType?: 'User' | 'Organization',
  ): Promise<InstallationRecord> | InstallationRecord;
  getInstallation(tenantId: string, id: string): Promise<InstallationRecord | null> | InstallationRecord | null;
  getInstallationByGithubId(githubInstallationId: number): Promise<InstallationRecord | null> | InstallationRecord | null;
  listInstallations(tenantId: string): Promise<InstallationRecord[]> | InstallationRecord[];
  updateInstallationStatus(
    tenantId: string,
    githubInstallationId: number,
    status: 'active' | 'suspended' | 'deleted',
    eventTimeMs?: number,
  ): Promise<boolean> | boolean;
  revokeRepository?(tenantId: string, id: string): Promise<boolean> | boolean;
  revokeRepositoryByGithubId?(tenantId: string, githubRepoId: number): Promise<boolean> | boolean;
  saveRepository(
    tenantId: string,
    installationId: string,
    data: Omit<RepositoryRecord, 'id' | 'tenantId' | 'installationId' | 'status' | 'createdAt' | 'updatedAt'> & {
      id?: string;
      status?: 'connected' | 'disconnected' | 'revoked';
    },
  ): Promise<RepositoryRecord> | RepositoryRecord;
  getRepository(tenantId: string, idOrFullName: string): Promise<RepositoryRecord | null> | RepositoryRecord | null;
  listRepositories(tenantId: string): Promise<RepositoryRecord[]> | RepositoryRecord[];

  // Onboarding
  createOnboardingState(
    tenantId: string,
    userId: string,
    targetAccount?: string,
    ttlMinutes?: number,
  ): Promise<InstallationOnboardingState> | InstallationOnboardingState;
  getOnboardingState(token: string): Promise<InstallationOnboardingState | null> | InstallationOnboardingState | null;
  verifyAndLinkInstallation(
    stateToken: string,
    githubInstallationId: number,
    accountLogin: string,
    accountType?: 'User' | 'Organization',
  ): Promise<InstallationRecord> | InstallationRecord;
  createOAuthState?(ttlSeconds?: number): Promise<{ token: string; expiresAt: string; persisted: boolean }> | { token: string; expiresAt: string; persisted: boolean };
  consumeOAuthState?(token: string): Promise<boolean> | boolean;

  // Findings
  saveFinding(
    tenantId: string,
    repositoryId: string,
    data: Omit<FindingRecord, 'id' | 'tenantId' | 'repositoryId' | 'createdAt'> & { id?: string; status?: 'open' | 'fixing' | 'validated' | 'approved' | 'pr_created' | 'dismissed' },
  ): Promise<FindingRecord> | FindingRecord;
  getFinding(tenantId: string, id: string): Promise<FindingRecord | null> | FindingRecord | null;
  listFindings(tenantId: string, repositoryId?: string): Promise<FindingRecord[]> | FindingRecord[];

  // Patches & Validations
  savePatch(
    tenantId: string,
    findingId: string,
    diffContent: string,
    lockfileUpdates?: string,
    id?: string,
  ): Promise<PatchRecord> | PatchRecord;
  getPatch(tenantId: string, id: string): Promise<PatchRecord | null> | PatchRecord | null;
  getPatchByFinding(tenantId: string, findingId: string): Promise<PatchRecord | null> | PatchRecord | null;
  saveValidation(
    tenantId: string,
    patchId: string,
    data: Omit<ValidationRecord, 'id' | 'tenantId' | 'patchId' | 'createdAt'> & { id?: string },
  ): Promise<ValidationRecord> | ValidationRecord;
  getValidation(tenantId: string, id: string): Promise<ValidationRecord | null> | ValidationRecord | null;
  getValidationByPatch(tenantId: string, patchId: string): Promise<ValidationRecord | null> | ValidationRecord | null;

  // Approvals
  approvePatch(
    tenantId: string,
    patchId: string,
    userId: string,
    expectedDiffHash: string,
  ): Promise<ApprovalRecord> | ApprovalRecord;
  getActiveApproval(tenantId: string, patchId: string): Promise<ApprovalRecord | null> | ApprovalRecord | null;
  invalidateApprovalsForPatch(tenantId: string, patchId: string, reason?: string): Promise<void> | void;

  // Pull Requests
  savePullRequest(
    tenantId: string,
    data: {
      repositoryId: string;
      findingId: string;
      patchId: string;
      approvalId: string;
      githubPrNumber: number;
      githubPrUrl: string;
      branchName: string;
      commitSha: string;
      isDraft?: boolean;
      isSimulation?: boolean;
      deliveryBlockedReason?: string;
    },
  ): Promise<PullRequestRecord> | PullRequestRecord;
  getPullRequest(tenantId: string, id: string): Promise<PullRequestRecord | null> | PullRequestRecord | null;
  getPullRequestByFinding(tenantId: string, findingId: string): Promise<PullRequestRecord | null> | PullRequestRecord | null;
  getPullRequestByCommitSha?(commitSha: string): Promise<PullRequestRecord | null> | PullRequestRecord | null;
  updatePullRequestStatus?(tenantId: string, id: string, status: 'open' | 'merged' | 'closed'): Promise<boolean | void> | boolean | void;
  listPullRequests(tenantId: string, repositoryId?: string): Promise<PullRequestRecord[]> | PullRequestRecord[];

  // Distributed Delivery Claims
  claimDelivery(
    tenantId: string,
    patchId: string,
    workerId: string,
    ttlSeconds?: number,
  ): Promise<boolean> | boolean;
  releaseDeliveryClaim(
    tenantId: string,
    patchId: string,
    status: 'released' | 'completed',
    expectedWorkerId?: string,
  ): Promise<void> | void;
  getDeliveryClaim(tenantId: string, patchId: string): Promise<DeliveryClaimRecord | null> | DeliveryClaimRecord | null;

  // Durable delivery operations (S5.1 storage; no GitHub / recoverer)
  getDeliveryOperation?(
    tenantId: string,
    patchId: string,
  ): Promise<DeliveryOperationRecord | null> | DeliveryOperationRecord | null;
  ensureDeliveryOperation?(
    input: EnsureDeliveryOperationInput,
  ): Promise<DeliveryOperationRecord> | DeliveryOperationRecord;
  acquireDeliveryOperationLease?(
    input: AcquireDeliveryOperationLeaseInput,
  ): Promise<DeliveryOperationRecord> | DeliveryOperationRecord;
  transitionDeliveryOperation?(
    input: TransitionDeliveryOperationInput,
  ): Promise<DeliveryOperationRecord> | DeliveryOperationRecord;
  /**
   * Atomic create-intent gate (H2): sets githubRequestPhase=creating_pr under a live
   * worker lease. Only ok:true authorizes a GitHub PR POST. Never blind-retry after
   * already_creating_pr or pr_number_present.
   */
  beginCreatingPrPhase?(
    input: BeginCreatingPrPhaseInput,
  ): Promise<BeginCreatingPrPhaseResult> | BeginCreatingPrPhaseResult;
  /**
   * Release reserved quota for a confirmed `failed_terminal` operation only when
   * remote PR absence is proven: no githubPrNumber, githubRequestPhase !== creating_pr,
   * and reconcileStatus is not inconclusive. Never use for unresolved_manual_review
   * or ambiguous / unproven create outcomes. Uses full M4/M5 retain semantics.
   */
  releaseQuotaForFailedTerminalOperation?(
    tenantId: string,
    patchId: string,
  ): Promise<void> | void;

  // Watch Targets
  listWatchTargets(tenantId: string): Promise<WatchTargetRecord[]> | WatchTargetRecord[];
  getWatchTarget(tenantId: string, packageName: string): Promise<WatchTargetRecord | null> | WatchTargetRecord | null;
  saveWatchTarget(
    tenantId: string,
    target: Omit<WatchTargetRecord, 'id' | 'tenantId' | 'createdAt' | 'updatedAt'>,
  ): Promise<WatchTargetRecord> | WatchTargetRecord;
  updateWatchTarget(
    tenantId: string,
    packageName: string,
    updates: Partial<WatchTargetRecord>,
  ): Promise<WatchTargetRecord | null> | WatchTargetRecord | null;

  // Webhooks
  recordWebhookDelivery(deliveryId: string, event: string, signature: string): Promise<boolean> | boolean;
  isWebhookProcessed(deliveryId: string): Promise<boolean> | boolean;
  /** Optional: inspect prior delivery for payload-hash / replay conflict checks. */
  getWebhookDelivery?(
    deliveryId: string,
  ): Promise<{ deliveryId: string; event: string; signature: string; status: string } | null> | {
    deliveryId: string;
    event: string;
    signature: string;
    status: string;
  } | null;

  // Jobs — tenant ownership and worker lease fencing required (no job-id-only auth)
  createJob<TPayload = unknown>(
    tenantId: string,
    repositoryId: string,
    type: JobType,
    payload: TPayload,
    maxAttempts?: number,
  ): Promise<JobRecord<TPayload>> | JobRecord<TPayload>;
  getJob(tenantId: string, jobId: string): Promise<JobRecord | null> | JobRecord | null;
  listJobs(tenantId: string, repositoryId?: string): Promise<JobRecord[]> | JobRecord[];
  claimNextJob(tenantId: string, workerId: string): Promise<JobRecord | null> | JobRecord | null;
  renewJobLease(tenantId: string, jobId: string, workerId: string): Promise<JobRecord> | JobRecord;
  completeJob(
    tenantId: string,
    jobId: string,
    result?: unknown,
    workerId?: string,
  ): Promise<void> | void;
  failJob(
    tenantId: string,
    jobId: string,
    error: string,
    retryable?: boolean,
    retryDelayMs?: number,
    workerId?: string,
  ): Promise<void> | void;

  // Repository Scans & Dependency Mapping
  saveScanResult(tenantId: string, repositoryId: string, result: RepositoryScanResult): Promise<void> | void;
  getLatestScanResult(tenantId: string, repositoryId: string): Promise<RepositoryScanResult | null> | RepositoryScanResult | null;
}
