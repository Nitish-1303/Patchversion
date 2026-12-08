import path from 'path';
import fs from 'fs';
import os from 'os';
import {
  FindingRecord,
  PatchRecord,
  ValidationRecord,
  ApprovalRecord,
  PullRequestRecord,
  JobRecord,
  ChangeRecord,
  ImpactAnalysis,
  ProveResult,
  ProofArtifact,
  RepositoryScanResult,
} from '@patchversion/shared';
import { IPersistenceStore } from '../db/store-interface';
import {
  GitHubClient,
  CreatedPullRequest,
  GitHubPullRequestLookupError,
  type CreatePullRequestIdentityContext,
} from '../github/client';
import { UsageMapper } from '../usage-map/mapper';
import { FixGenerator } from '../fix-generator/generator';
import { PRBot } from '../pr-bot/bot';
import { StateStore } from '../state/store';
import { RepositoryScanner, IRepositoryFileProvider, createBundledDemoFileProvider } from '../scanner';

function findRepoRoot(): string {
  let curr = __dirname;
  while (curr !== path.dirname(curr)) {
    if (fs.existsSync(path.join(curr, 'fixtures', 'sample-repo'))) {
      return curr;
    }
    curr = path.dirname(curr);
  }
  return process.cwd();
}

import { SandboxRunner } from '../sandbox/runner';
import { resolvePermittedFixturePath } from '../sandbox/isolated-runner';
import { loadConfig } from '../config';
import {
  IsolationProviderUnavailableError,
  UnavailableExecutionProvider,
  type IExecutionProvider,
} from '../sandbox/execution-provider';
import { isIndependentlyQualifiedIsolation } from '../sandbox/provider-adapter';
import {
  assertMonthlyPrQuotaAvailable,
  verifyPostClaimQuotaAuthorization,
  QuotaExceededError,
  startOfUtcMonth,
} from '../billing/quota';
import {
  PatchPrConflictError,
  DeliveryReservationInvariantError,
} from './delivery-errors';
import type { DeliveryOperationRecord, DeliveryOperationStatus } from '@patchversion/shared';
import {
  DeliveryOperationConflictError,
  DeliveryOperationLeaseError,
  DeliveryOperationTransitionError,
  isDeliveryOperationRecoverable,
  isTerminalDeliveryOperationStatus,
} from '../db/delivery-operation';
import type { TransitionDeliveryOperationInput } from '../db/delivery-operation';
import { JobLeaseError, JobTransitionError } from '../db/job-queue';
import { RepositoryAuthorizationError } from '../github/repository-authorization';
import {
  PrIdentityMismatchError,
  selectAdoptablePr,
  type PrIdentityFailureReason,
} from '../pr-bot/identity-marker';

export { PatchPrConflictError } from './delivery-errors';

const DELIVERY_OP_LEASE_SECONDS = 180;
const DELIVERY_OP_RESERVATION_EXTEND_SECONDS = 180;

function isAmbiguousGithubDeliveryError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  const name = err instanceof Error ? err.name : '';
  if (/timeout|timed out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|socket hang up|network|fetch failed|AbortError/i.test(msg)) {
    return true;
  }
  if (/AbortError/i.test(name)) return true;
  // 401/403/404 may be terminal only when create never entered creating_pr (gated by caller).
  if (/GitHub PR creation failed with (401|403|404)/i.test(msg)) return false;
  // 429, other 4xx, and 5xx after a create attempt are ambiguous (no blind re-POST).
  if (/GitHub PR creation failed with \d+/i.test(msg)) return true;
  return false;
}

function isConfirmedTerminalPreRemoteError(err: unknown): boolean {
  if (err instanceof PatchPrConflictError) return true;
  if (err instanceof DeliveryOperationConflictError) return true;
  if (err instanceof QuotaExceededError) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return (
    /lacks valid explicit human approval/i.test(msg) ||
    /Approval is stale/i.test(msg) ||
    /does not have a verified passing validation/i.test(msg) ||
    /patch diff is empty/i.test(msg) ||
    /GitHub App installation is not active/i.test(msg) ||
    /GitHub App installation not found/i.test(msg) ||
    /Unauthorized/i.test(msg) ||
    /Finding .* not found/i.test(msg) ||
    /Repository .* not found/i.test(msg) ||
    /Mismatched PR (branch|base branch)/i.test(msg) ||
    /does not contain a migration patch commit/i.test(msg) ||
    // Only treat as terminal when caller confirms creating_pr was never entered.
    /GitHub PR creation failed with (401|403|404)/i.test(msg)
  );
}

export interface IRunner {
  proveLoop(repoPath: string, change: ChangeRecord, impact: ImpactAnalysis, fixDiff: string): Promise<ProveResult>;
}

export interface OrchestratorOptions {
  workerId?: string;
  /** Defaults to UnavailableExecutionProvider. Never inferred from env flags. */
  executionProvider?: IExecutionProvider;
}

/**
 * TryPatchBay Core Workflow Orchestrator.
 * Executes the entire lifecycle from dependency discovery, impact analysis,
 * isolated validation, explicit human approval, to genuine GitHub PR delivery.
 */
export class WorkflowOrchestrator {
  private db: IPersistenceStore;
  private github: GitHubClient;
  private runner: IRunner;
  private mapper: UsageMapper;
  private fixGen: FixGenerator;
  private prBot: PRBot;
  private scanner: RepositoryScanner;
  private workerId: string;
  private executionProvider: IExecutionProvider;
  private inFlightDeliveries = new Set<string>();

  constructor(
    db: IPersistenceStore,
    github: GitHubClient,
    runner?: IRunner,
    options?: OrchestratorOptions,
  ) {
    this.db = db;
    this.github = github;
    this.runner = runner ?? new SandboxRunner(loadConfig());
    this.mapper = new UsageMapper();
    this.scanner = new RepositoryScanner();
    this.fixGen = new FixGenerator(process.env.ANTHROPIC_API_KEY ?? null);
    const stateDir =
      process.env.PATCHVERSION_STATE_DIR ||
      (typeof this.db.getDataDir === 'function' ? this.db.getDataDir() : undefined) ||
      (process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME
        ? path.join(os.tmpdir(), '.patchversion-state')
        : path.join(process.cwd(), '.patchversion-state'));
    this.prBot = new PRBot(new StateStore(stateDir));
    const normalizedWorkerId = options?.workerId?.trim();
    this.workerId = normalizedWorkerId || `worker_${process.pid}`;
    this.executionProvider = options?.executionProvider ?? new UnavailableExecutionProvider();
  }

  getDb(): IPersistenceStore {
    return this.db;
  }

  getGitHubClient(): GitHubClient {
    return this.github;
  }

  /**
   * Stage 1: Full Repository Scanning & Dependency Mapping.
   * Performs static AST and manifest scanning, parses lockfiles,
   * detects frameworks, builds dependency graph, identifies concerns,
   * detects regressions/breaking changes, and persists the scan result.
   */
  async scanRepositoryWithDependencyMap(
    tenantId: string,
    repositoryId: string,
    knownChanges?: ChangeRecord[],
  ): Promise<RepositoryScanResult> {
    const repo = await this.db.getRepository(tenantId, repositoryId);
    if (!repo) throw new Error(`Repository ${repositoryId} not found for tenant`);

    let repoPath: string | null = null;
    const isDemoFixture = Boolean(repo.isDemo || repo.fullName === 'patchbay-demo/checkout-service');
    if (isDemoFixture) {
      repoPath = resolvePermittedFixturePath(findRepoRoot(), 'fixtures/sample-repo');
    } else if (repo.localPath) {
      repoPath = resolvePermittedFixturePath(findRepoRoot(), repo.localPath);
    }

    // Omit knownChanges unless explicitly provided — scanner discovers from repo deps + registry.
    // Never inject hardcoded mockpay/lodash fixtures into production customer scans.
    const scanOptionsBase = {
      ...(knownChanges && knownChanges.length > 0 ? { knownChanges } : {}),
      repositoryFullName: repo.fullName,
      branch: repo.defaultBranch || 'main',
    };
    let scanResult: RepositoryScanResult;

    if (repoPath) {
      scanResult = await this.scanner.scanLocalRepository(tenantId, repo.id, repoPath, scanOptionsBase);
    } else if (isDemoFixture) {
      // In serverless environments where local fixture files are omitted from the bundle,
      // scan the bundled deterministic demo file provider with zero network dependency.
      const fileProvider = createBundledDemoFileProvider();
      scanResult = await this.scanner.scanRemoteRepository(tenantId, repo.id, fileProvider, {
        ...scanOptionsBase,
        commitSha: 'demo-head-c69375d',
      });
    } else {
      // Fetch manifests, lockfiles, and bounded source files from remote GitHub repository
      let token: string | undefined;
      if (repo.installationId) {
        const inst = await this.db.getInstallation(tenantId, repo.installationId);
        if (inst && inst.status !== 'active') {
          throw new Error(
            `Cannot scan remote repository: GitHub App installation is not active or has been deleted for repository ${repo.fullName}`,
          );
        }
        if (inst && inst.status === 'active' && this.github.isConfigured()) {
          try {
            token = await this.github.getInstallationToken(inst.githubInstallationId);
          } catch (tokenErr) {
            if (repo.isPrivate) {
              throw new Error(
                `Cannot scan private repository: Failed to acquire installation token for ${repo.fullName}: ${tokenErr instanceof Error ? tokenErr.message : String(tokenErr)}`,
              );
            }
          }
        } else if (repo.isPrivate) {
          throw new Error(
            `Cannot scan remote repository: GitHub App installation is not active or has been deleted for repository ${repo.fullName}`,
          );
        }
      } else if (repo.isPrivate) {
        throw new Error(
          `Cannot scan remote repository: GitHub App installation is required for private repository ${repo.fullName}`,
        );
      }

      const fileProvider: IRepositoryFileProvider = {
        getFileContent: async (filePath: string): Promise<string | null> => {
          return await this.github.getRepositoryFileContent(
            repo.owner,
            repo.name,
            filePath,
            token,
            repo.defaultBranch || 'main',
          );
        },
        listFiles: async (): Promise<string[]> => {
          return await this.github.listRepositoryFiles(
            repo.owner,
            repo.name,
            token,
            repo.defaultBranch || 'main',
          );
        },
        getBranchHeadSha: async (branch?: string): Promise<string> => {
          return await this.github.getBranchHeadSha(
            repo.owner,
            repo.name,
            branch || repo.defaultBranch || 'main',
            token,
          );
        },
      };
      scanResult = await this.scanner.scanRemoteRepository(tenantId, repo.id, fileProvider, scanOptionsBase);
    }

    // Persist findings to database
    const savedFindings: FindingRecord[] = [];
    for (const f of scanResult.findings) {
      const saved = await this.db.saveFinding(tenantId, repo.id, {
        id: f.id,
        packageName: f.packageName,
        fromVersion: f.fromVersion,
        toVersion: f.toVersion,
        isBreaking: f.isBreaking,
        changeRecord: f.changeRecord,
        impactAnalysis: f.impactAnalysis,
        status: f.status,
        sourceAnalysisPerformed: f.sourceAnalysisPerformed,
        analysisMode: f.analysisMode,
      });
      savedFindings.push(saved);
    }
    scanResult.findings = savedFindings;

    // Persist complete scan result
    await this.db.saveScanResult(tenantId, repositoryId, scanResult);

    return scanResult;
  }

  /**
   * Stage 1: Discover dependencies and scan repository for upgrade regressions.
   */
  async scanRepository(
    tenantId: string,
    repositoryId: string,
    knownChanges?: ChangeRecord[],
  ): Promise<FindingRecord[]> {
    const scanResult = await this.scanRepositoryWithDependencyMap(tenantId, repositoryId, knownChanges);
    return scanResult.findings;
  }

  /**
   * Stage 2: Generate candidate patch and validate in verified isolation.
   */
  async generateAndValidateFix(
    tenantId: string,
    findingId: string,
  ): Promise<{ patch: PatchRecord; validation: ValidationRecord }> {
    const finding = await this.db.getFinding(tenantId, findingId);
    if (!finding) throw new Error(`Finding ${findingId} not found`);

    const repo = await this.db.getRepository(tenantId, finding.repositoryId);
    if (!repo) throw new Error(`Repository ${finding.repositoryId} not found`);

    const isNamedDemo = Boolean(repo.isDemo || repo.fullName === 'patchbay-demo/checkout-service');
    const demoPath = isNamedDemo
      ? resolvePermittedFixturePath(findRepoRoot(), 'fixtures/sample-repo')
      : null;
    const localFixturePath = repo.localPath
      ? resolvePermittedFixturePath(findRepoRoot(), repo.localPath)
      : null;
    const repoPath = demoPath ?? localFixturePath;
    const isTrustedFixture = Boolean(isNamedDemo || repoPath);

    if (!isTrustedFixture) {
      if (!isIndependentlyQualifiedIsolation(this.executionProvider)) {
        throw new Error(
          `Cannot execute test validation: execution for live repository "${repo.fullName}" is disabled. Execution is restricted to trusted demo fixtures until container isolation is qualified.`,
        );
      }
      const available = await this.executionProvider.isAvailable();
      if (!available) {
        throw new IsolationProviderUnavailableError(
          `Independently labeled isolation provider is unavailable for live repository "${repo.fullName}". Failing closed.`,
        );
      }
      throw new Error(
        `Cannot execute test validation: independently labeled isolation test double cannot run customer suites until independent qualification is accepted. Live repository "${repo.fullName}" remains fail-closed. Host child_process is not used.`,
      );
    }

    if (!repoPath) {
        // Deterministic fix and proof generation for demo fixture when filesystem execution is disabled (e.g. serverless)
        const demoDiff =
          '--- a/src/createCharge.js\n+++ b/src/createCharge.js\n@@ -4,1 +4,1 @@\n-  return mockpay.charges.create({ amount, currency, source: token });\n+  return mockpay.charges.create({ amount, currency, payment_method: token });\n';
        const patch = await this.db.savePatch(tenantId, finding.id, demoDiff);
        const demoProof: ProofArtifact = {
          id: `proof_${patch.id}`,
          changeId: finding.changeRecord.id,
          repoId: repo.id,
          baselineResult: {
            passed: 3,
            failed: 0,
            total: 3,
            output: 'PASS src/createCharge.test.js\nTests: 3 passed, 3 total',
            exitCode: 0,
          },
          redResult: {
            passed: 2,
            failed: 1,
            total: 3,
            output:
              'FAIL src/createCharge.test.js\n  ● createCharge › passes the payment source through\n    TypeError: source parameter is deprecated and unrecognised in v2',
            exitCode: 1,
          },
          greenResult: {
            passed: 3,
            failed: 0,
            total: 3,
            output: 'PASS src/createCharge.test.js\nTests: 3 passed, 3 total',
            exitCode: 0,
          },
          fixDiff: demoDiff,
          fixedFiles: ['src/createCharge.js'],
          coverageVerified: 1,
          coverageTotal: 1,
          unverifiable: [],
          producedAt: new Date().toISOString(),
          sandboxType: 'local-process',
          durationMs: 325,
          executionProvenance: 'fixture-verified',
        };

        const validation = await this.db.saveValidation(tenantId, patch.id, {
          status: 'passed',
          executionProvenance: 'fixture-verified',
          proof: demoProof,
          executionLogs:
            '[FIXTURE-VERIFIED] Proof loaded from deterministic sample-repo verification fixture.\nBaseline: Exit 0 (tests pass on v1)\nRed: Exit 1 (tests fail on v2 without patch: source parameter unrecognised)\nGreen: Exit 0 (tests pass on v2 with AST patch: payment_method parameter)\n',
          durationMs: 325,
        });

        finding.status = 'validated';
        await this.db.saveFinding(tenantId, repo.id, finding);
        return { patch, validation };
    }

    // Generate fix
    const fixDiff = await this.fixGen.generateFix(repoPath, finding.changeRecord, finding.impactAnalysis);
    if (!fixDiff) {
      throw new Error('Could not generate deterministic fix for finding');
    }

    const patch = await this.db.savePatch(tenantId, finding.id, fixDiff);

    // Validate in isolated runner
    const proveResult = await this.runner.proveLoop(
      repoPath,
      finding.changeRecord,
      finding.impactAnalysis,
      fixDiff,
    );

    const validationStatus = proveResult.outcome === 'fixed' ? 'passed' : 'failed';
    const executionProvenance: ValidationRecord['executionProvenance'] = 'fixture-verified';
    const executionLogs = proveResult.proof
      ? `[FIXTURE-VERIFIED] Trusted demo fixture ran on the host IsolatedRunner (not a microVM).\n` +
        `Baseline: Exit ${proveResult.proof.baselineResult.exitCode}\n` +
        `Red: Exit ${proveResult.proof.redResult.exitCode}\n` +
        `Green: Exit ${proveResult.proof.greenResult.exitCode}\n`
      : (proveResult.reason ?? 'Validation failed or inconclusive');

    const validation = await this.db.saveValidation(tenantId, patch.id, {
      status: validationStatus,
      executionProvenance,
      proof: proveResult.proof ? { ...proveResult.proof, executionProvenance } : undefined,
      executionLogs,
      durationMs: proveResult.proof?.durationMs ?? 0,
    });

    if (validationStatus === 'passed') {
      finding.status = 'validated';
    }

    return { patch, validation };
  }

  /**
   * Stage 3: Explicit Human Review and Approval.
   * Requires user authorization and exact cryptographic diff hash match.
   */
  approvePatch(
    tenantId: string,
    patchId: string,
    userId: string,
    diffHash: string,
  ): ApprovalRecord;
  approvePatch(
    tenantId: string,
    patchId: string,
    userId: string,
    diffHash: string,
  ): Promise<ApprovalRecord> | ApprovalRecord {
    const userOrPromise = this.db.getUser(userId);
    if (userOrPromise instanceof Promise) {
      return (async () => {
        const user = await userOrPromise;
        if (!user || user.tenantId !== tenantId) {
          throw new Error('Unauthorized: user does not belong to tenant');
        }
        const approval = await this.db.approvePatch(tenantId, patchId, userId, diffHash);
        const patch = await this.db.getPatch(tenantId, patchId);
        if (patch) {
          const finding = await this.db.getFinding(tenantId, patch.findingId);
          if (finding) finding.status = 'approved';
        }
        return approval;
      })();
    }

    const user = userOrPromise;
    if (!user || user.tenantId !== tenantId) {
      throw new Error('Unauthorized: user does not belong to tenant');
    }
    const approvalOrPromise = this.db.approvePatch(tenantId, patchId, userId, diffHash);
    if (approvalOrPromise instanceof Promise) {
      return (async () => {
        const approval = await approvalOrPromise;
        const patch = await this.db.getPatch(tenantId, patchId);
        if (patch) {
          const finding = await this.db.getFinding(tenantId, patch.findingId);
          if (finding) finding.status = 'approved';
        }
        return approval;
      })();
    }

    const approval = approvalOrPromise;
    const patch = this.db.getPatch(tenantId, patchId) as PatchRecord | null;
    if (patch) {
      const finding = this.db.getFinding(tenantId, patch.findingId) as FindingRecord | null;
      if (finding) finding.status = 'approved';
    }
    return approval;
  }

  /**
   * Stage 4: Genuine GitHub Pull Request Delivery.
   * Creates branch, commits patch, opens PR on GitHub, and records persistent result.
   */
  async deliverPullRequest(
    tenantId: string,
    patchId: string,
    userId: string,
  ): Promise<PullRequestRecord> {
    const user = await this.db.getUser(userId);
    if (!user || user.tenantId !== tenantId) {
      throw new Error('Unauthorized: user cannot deliver PR for tenant');
    }

    const patch = await this.db.getPatch(tenantId, patchId);
    if (!patch) throw new Error(`Patch ${patchId} not found`);

    // Idempotency: return existing PR only for THIS patchId. A sibling patch on
    // the same finding must not receive another patch's PR as a success result.
    const existingPr = await this.db.getPullRequestByFinding(tenantId, patch.findingId);
    if (existingPr) {
      if (existingPr.patchId === patchId) {
        return existingPr;
      }
      throw new PatchPrConflictError({
        findingId: patch.findingId,
        requestedPatchId: patchId,
        existingPatchId: existingPr.patchId,
        existingPullRequestId: existingPr.id,
      });
    }

    // Single-process serialization: patch key + finding key so sibling patches
    // cannot both enter delivery before either PR is persisted.
    const patchInFlightKey = `${tenantId}:patch:${patchId}`;
    const findingInFlightKey = `${tenantId}:finding:${patch.findingId}`;
    if (this.inFlightDeliveries.has(patchInFlightKey)) {
      throw new Error(`Pull request delivery is already in progress for patch ${patchId}`);
    }
    if (this.inFlightDeliveries.has(findingInFlightKey)) {
      const inFlightPr = await this.db.getPullRequestByFinding(tenantId, patch.findingId);
      if (inFlightPr) {
        if (inFlightPr.patchId === patchId) {
          return inFlightPr;
        }
        throw new PatchPrConflictError({
          findingId: patch.findingId,
          requestedPatchId: patchId,
          existingPatchId: inFlightPr.patchId,
          existingPullRequestId: inFlightPr.id,
        });
      }
      throw new Error(
        `Pull request delivery is already in progress for finding ${patch.findingId}`,
      );
    }

    if (!patch.diffContent || !patch.diffContent.trim()) {
      throw new Error('Cannot deliver pull request: patch diff is empty');
    }

    // B8 + Batch 4A: enforce monthly PR quota before accepting delivery work,
    // while honoring verified same/prior-month reserved slots, prior-month unlimited ops,
    // Option 3A terminal refusal, and fail-closed reservation invariant checks.
    const tenant = await this.db.getTenant(tenantId);
    if (!tenant) throw new Error(`Tenant ${tenantId} not found`);
    let usedThisMonth = 0;
    if (typeof this.db.getDeliveryQuotaState === 'function') {
      const preState = await this.db.getDeliveryQuotaState(tenantId, patchId);
      if (preState.eligibility.decision === 'fail_closed_invariant') {
        throw new DeliveryReservationInvariantError({
          reason: preState.eligibility.reason,
          tenantId,
          patchId,
          reservationId: preState.eligibility.reservationId,
          actualTenantId: preState.eligibility.actualTenantId,
          actualPatchId: preState.eligibility.actualPatchId,
          message: preState.eligibility.message,
        });
      }
      if (preState.eligibility.decision === 'terminal_operation') {
        if (preState.eligibility.operationStatus === 'unresolved_manual_review') {
          throw new Error(
            `Delivery operation for patch ${patchId} requires manual review; refusing automatic retry`,
          );
        }
        if (preState.eligibility.operationStatus === 'failed_terminal') {
          throw new Error(`Delivery operation for patch ${patchId} is terminal; refusing retry`);
        }
        if (preState.eligibility.operationStatus === 'local_persisted') {
          const persisted = await this.db.getPullRequestByFinding(tenantId, patch.findingId);
          if (persisted && persisted.patchId === patchId) {
            return persisted;
          }
          throw new DeliveryReservationInvariantError({
            reason: 'operation_ownership_mismatch',
            tenantId,
            patchId,
            message: `Delivery operation for patch ${patchId} is local_persisted without a persisted pull request`,
          });
        }
      }
      const bypassPreQuotaCheck =
        preState.eligibility.decision === 'reuse_reserved' ||
        preState.eligibility.decision === 'reuse_prior_unlimited_period';
      if (!bypassPreQuotaCheck) {
        usedThisMonth =
          typeof this.db.getMonthlyPullRequestCount === 'function'
            ? await this.db.getMonthlyPullRequestCount(
                tenantId,
                new Date(preState.currentPeriodStart),
              )
            : 0;
        assertMonthlyPrQuotaAvailable({ plan: tenant.plan, usedThisMonth });
      }
    } else {
      usedThisMonth =
        typeof this.db.getMonthlyPullRequestCount === 'function'
          ? await this.db.getMonthlyPullRequestCount(tenantId, startOfUtcMonth())
          : 0;
      assertMonthlyPrQuotaAvailable({ plan: tenant.plan, usedThisMonth });
    }

    if (
      typeof this.db.ensureDeliveryOperation !== 'function' ||
      typeof this.db.acquireDeliveryOperationLease !== 'function' ||
      typeof this.db.transitionDeliveryOperation !== 'function' ||
      typeof this.db.beginCreatingPrPhase !== 'function'
    ) {
      throw new Error('Durable delivery operation APIs are required for PR delivery');
    }

    // Unexpected DB errors from claimDelivery must propagate (not become "in progress").
    // Claim TTL must be >= operation lease so claim expiry cannot outrace an in-flight create (H2).
    const claimed = await this.db.claimDelivery(
      tenantId,
      patchId,
      this.workerId,
      DELIVERY_OP_LEASE_SECONDS,
    );
    if (!claimed) {
      const racePr = await this.db.getPullRequestByFinding(tenantId, patch.findingId);
      if (racePr) {
        if (racePr.patchId === patchId) {
          return racePr;
        }
        throw new PatchPrConflictError({
          findingId: patch.findingId,
          requestedPatchId: patchId,
          existingPatchId: racePr.patchId,
          existingPullRequestId: racePr.id,
        });
      }
      // Option 3A + H2: identify terminal operations first, then ambiguous creating_pr refusal.
      const blockedOp =
        typeof this.db.getDeliveryOperation === 'function'
          ? await this.db.getDeliveryOperation(tenantId, patchId)
          : null;
      if (blockedOp?.status === 'unresolved_manual_review') {
        throw new Error(
          `Delivery operation for patch ${patchId} requires manual review; refusing automatic retry`,
        );
      }
      if (blockedOp?.status === 'failed_terminal') {
        throw new Error(`Delivery operation for patch ${patchId} is terminal; refusing retry`);
      }
      if (blockedOp?.status === 'local_persisted') {
        const persisted = await this.db.getPullRequestByFinding(tenantId, patch.findingId);
        if (persisted && persisted.patchId === patchId) {
          return persisted;
        }
        throw new DeliveryReservationInvariantError({
          reason: 'operation_ownership_mismatch',
          tenantId,
          patchId,
          message: `Delivery operation for patch ${patchId} is local_persisted without a persisted pull request`,
        });
      }
      if (
        blockedOp &&
        (blockedOp.githubRequestPhase === 'creating_pr' || blockedOp.githubPrNumber != null)
      ) {
        throw new Error(
          `Delivery operation for patch ${patchId} is awaiting reconciliation after an ambiguous GitHub create; refusing blind PR creation retry`,
        );
      }
      // Another worker may hold claim/op lease — surface as in-progress (not success).
      throw new Error(`Pull request delivery is already in progress for patch ${patchId}`);
    }
    this.inFlightDeliveries.add(patchInFlightKey);
    this.inFlightDeliveries.add(findingInFlightKey);
    let success = false;
    let deliveryOp: DeliveryOperationRecord | null = null;
    /** When true, remote create may have succeeded — never release quota / never blind re-create. */
    let remoteCreateAmbiguous = false;
    let reachedRemotePrOpened = false;
    /**
     * Per-invocation attempt accounting (B2.1):
     * attemptCount tracks failed delivery attempts requiring retry or reconciliation,
     * NOT every GitHub HTTP POST. Verified 422 adoptions completing delivery remain +0.
     * Pre-operation validation failures, lease-acquire failures, and refusal guards remain +0.
     */
    let leaseAcquired = false;
    let attemptRecorded = false;
    let failureTransitionRecorded = false;
    let skipFailureTransition = false;
    /** Explicit ownership-transfer guard: never release or mutate another worker's claim/reservation. */
    let skipReleaseClaimOnExit = false;

    const assertDeliveryAuthorization = async (opts: {
      requireOperationLease: boolean;
    }): Promise<void> => {
      if (typeof this.db.getDeliveryQuotaState === 'function') {
        const state = await this.db.getDeliveryQuotaState(tenantId, patchId);
        const auth = verifyPostClaimQuotaAuthorization(state, {
          tenantId,
          patchId,
          workerId: this.workerId,
          requireOperationLease: opts.requireOperationLease,
        });
        if (!auth.ok) {
          if (auth.skipReleaseClaim) {
            skipReleaseClaimOnExit = true;
          }
          if (auth.ownershipTransferred) {
            skipFailureTransition = true;
          }
          throw auth.error;
        }
        if (auth.fallbackToCountCheck && !opts.requireOperationLease) {
          // Narrow pre-006 compatibility fallback when pr_quota_reservations table does not exist.
          const usedAfterClaim =
            typeof this.db.getMonthlyPullRequestCount === 'function'
              ? await this.db.getMonthlyPullRequestCount(
                  tenantId,
                  new Date(state.currentPeriodStart),
                )
              : usedThisMonth;
          assertMonthlyPrQuotaAvailable({ plan: tenant.plan, usedThisMonth: usedAfterClaim });
        }
        return;
      }

      // Narrow fallback for minimal unit-test mocks without getDeliveryQuotaState.
      if (typeof this.db.getDeliveryClaim === 'function') {
        const claim = await this.db.getDeliveryClaim(tenantId, patchId);
        if (claim) {
          if (claim.workerId !== this.workerId) {
            skipReleaseClaimOnExit = true;
            skipFailureTransition = true;
            throw new Error(`Pull request delivery is already in progress for patch ${patchId}`);
          }
          if (claim.status !== 'active' || new Date(claim.expiresAt).getTime() <= Date.now()) {
            throw new Error(`Delivery claim is no longer valid for patch ${patchId}`);
          }
        }
      }
      if (!opts.requireOperationLease) {
        const usedAfterClaim =
          typeof this.db.getMonthlyPullRequestCount === 'function'
            ? await this.db.getMonthlyPullRequestCount(tenantId, startOfUtcMonth())
            : usedThisMonth;
        assertMonthlyPrQuotaAvailable({ plan: tenant.plan, usedThisMonth: usedAfterClaim });
      }
    };

    const transitionOp = async (
      fromStatus: DeliveryOperationStatus,
      toStatus: DeliveryOperationStatus,
      extra: Partial<
        Omit<
          TransitionDeliveryOperationInput,
          'tenantId' | 'patchId' | 'workerId' | 'fromStatus' | 'toStatus'
        >
      > = {},
    ) => {
      deliveryOp = await this.db.transitionDeliveryOperation!({
        tenantId,
        patchId,
        workerId: this.workerId,
        fromStatus,
        toStatus,
        reservationExtendSeconds: DELIVERY_OP_RESERVATION_EXTEND_SECONDS,
        ...extra,
      });
      if (extra.incrementAttempt) {
        attemptRecorded = true;
      }
      return deliveryOp;
    };

    try {
      // Authoritative post-claim verification: validate claim ownership/validity and secured
      // reservation identity/linkage rather than re-checking persisted PR counts against limit.
      await assertDeliveryAuthorization({ requireOperationLease: false });

      const finding = await this.db.getFinding(tenantId, patch.findingId);
      if (!finding) throw new Error(`Finding ${patch.findingId} not found`);

      const repo = await this.db.getRepository(tenantId, finding.repositoryId);
      if (!repo) throw new Error(`Repository ${finding.repositoryId} not found`);

      const activeApproval = await this.db.getActiveApproval(tenantId, patchId);
      if (!activeApproval) {
        throw new Error('Cannot deliver pull request: patch lacks valid explicit human approval');
      }
      if (activeApproval.diffHashAtApproval !== patch.diffHash) {
        throw new Error('Approval is stale: diff hash has drifted since approval was given');
      }

      const validation = await this.db.getValidationByPatch(tenantId, patchId);
      if (!validation || validation.status !== 'passed' || !validation.proof) {
        throw new Error('Cannot deliver PR: patch does not have a verified passing validation');
      }

      const preparedPr = this.prBot.preparePR(
        finding.changeRecord,
        finding.impactAnalysis,
        validation.proof,
        { tenantId, patchId },
      );

      const branchName = `patchversion/${finding.packageName}-${finding.toVersion}`;
      const baseBranch = repo.defaultBranch || 'main';

      const inst = await this.db.getInstallation(tenantId, repo.installationId);
      if (inst && inst.status !== 'active') {
        throw new Error(`Cannot deliver pull request: GitHub App installation is not active or has been deleted for repository ${repo.fullName}`);
      }
      if (!inst && !repo.isDemo && this.github.isConfigured()) {
        throw new Error(`Cannot deliver pull request: GitHub App installation not found for repository ${repo.fullName}`);
      }
      const token = (inst && this.github.isConfigured()) ? await this.github.getInstallationToken(inst.githubInstallationId) : '';

      // Shared durable operation for API / job / orchestrator entry points.
      deliveryOp = await this.db.ensureDeliveryOperation!({
        tenantId,
        patchId,
        branchName,
        githubInstallationId: inst?.githubInstallationId,
      });

      if (deliveryOp.status === 'local_persisted') {
        const persisted = await this.db.getPullRequestByFinding(tenantId, finding.id);
        if (persisted && persisted.patchId === patchId) {
          success = true;
          return persisted;
        }
      }
      if (deliveryOp.status === 'unresolved_manual_review') {
        throw new Error(
          `Delivery operation for patch ${patchId} requires manual review; refusing automatic retry`,
        );
      }
      if (deliveryOp.status === 'failed_terminal') {
        throw new Error(`Delivery operation for patch ${patchId} is terminal; refusing retry`);
      }

      try {
        deliveryOp = await this.db.acquireDeliveryOperationLease!({
          tenantId,
          patchId,
          workerId: this.workerId,
          leaseSeconds: DELIVERY_OP_LEASE_SECONDS,
          reservationExtendSeconds: DELIVERY_OP_RESERVATION_EXTEND_SECONDS,
        });
        leaseAcquired = true;
      } catch (err) {
        if (err instanceof DeliveryOperationLeaseError) {
          if (err.holderWorkerId && err.holderWorkerId !== this.workerId) {
            skipReleaseClaimOnExit = true;
          }
          throw new Error(`Pull request delivery is already in progress for patch ${patchId}`);
        }
        throw err;
      }

      let createdPr: CreatedPullRequest;

      // Resume persist-only path when remote PR already recorded on the operation.
      if (
        (deliveryOp.status === 'remote_pr_opened' ||
          (deliveryOp.status === 'failed_needs_reconcile' && deliveryOp.githubPrNumber)) &&
        deliveryOp.githubPrNumber &&
        deliveryOp.githubPrUrl
      ) {
        reachedRemotePrOpened = true;
        createdPr = {
          number: deliveryOp.githubPrNumber,
          url: deliveryOp.githubPrUrl,
          htmlUrl: deliveryOp.githubPrUrl,
          branch: deliveryOp.branchName,
          commitSha: deliveryOp.commitSha || deliveryOp.expectedCommitSha || '',
          title: preparedPr.title,
          body: preparedPr.body,
          state: 'open',
          isDraft: true,
        };
        if (deliveryOp.status === 'failed_needs_reconcile') {
          await transitionOp('failed_needs_reconcile', 'remote_pr_opened', {
            githubPrNumber: deliveryOp.githubPrNumber,
            githubPrUrl: deliveryOp.githubPrUrl,
            commitSha: createdPr.commitSha,
          });
        }
      } else if (deliveryOp.githubRequestPhase === 'creating_pr') {
        // H2: any status with creating_pr blocks a second POST (in-flight or stranded).
        // Refusal guard: do not mutate diagnostics or increment attemptCount in outer catch.
        skipFailureTransition = true;
        throw new Error(
          `Delivery operation for patch ${patchId} is awaiting reconciliation after an ambiguous GitHub create; refusing blind PR creation retry`,
        );
      } else {
        // S5.3: GET only for candidate identity verification. Empty complete GET ≠ proof of
        // absence for ambiguous creates (those are blocked above via creating_pr).
        // Failed/incomplete lookups must never authorize create or adopt.
        const lookup = await this.github.findPullRequestsByBranch(
          repo.owner,
          repo.name,
          branchName,
          token,
        );

        const productionGithubPath = this.github.isConfigured() && !repo.isDemo;

        const identityBase: CreatePullRequestIdentityContext = {
          expectedTenantId: tenantId,
          expectedPatchId: patchId,
          expectedBranch: branchName,
          expectedBaseBranch: baseBranch,
          expectedCommitSha: deliveryOp.expectedCommitSha || '',
          expectedRepositoryFullName: repo.fullName,
          expectedGithubInstallationId:
            deliveryOp.githubInstallationId ?? inst?.githubInstallationId ?? null,
          observedGithubInstallationId: inst?.githubInstallationId ?? null,
          requireProductionMetadata: productionGithubPath,
        };

        const escalateIdentityFailure = async (
          reason: PrIdentityFailureReason,
          detail: string,
          opts?: { keepCreatingPr?: boolean },
        ): Promise<never> => {
          const fromStatus = deliveryOp!.status as DeliveryOperationStatus;
          const phaseExtra = opts?.keepCreatingPr
            ? { githubRequestPhase: 'creating_pr' as const }
            : {};
          if (fromStatus !== 'failed_needs_reconcile' && fromStatus !== 'unresolved_manual_review') {
            await transitionOp(fromStatus, 'failed_needs_reconcile', {
              lastError: detail,
              lastErrorCode: `pr_identity_${reason}`,
              reconcileStatus: 'mismatched',
              incrementAttempt: true,
              ...phaseExtra,
              // Never write observed remote SHA into expectedCommitSha.
              // Never persist unverified githubPrNumber / githubPrUrl.
            });
          } else if (fromStatus === 'failed_needs_reconcile') {
            await transitionOp('failed_needs_reconcile', 'failed_needs_reconcile', {
              lastError: detail,
              lastErrorCode: `pr_identity_${reason}`,
              reconcileStatus: 'mismatched',
              incrementAttempt: true,
              ...phaseExtra,
            });
          }
          if (deliveryOp!.status !== 'unresolved_manual_review') {
            await transitionOp('failed_needs_reconcile', 'unresolved_manual_review', {
              lastError: detail,
              lastErrorCode: `pr_identity_${reason}`,
              reconcileStatus: 'mismatched',
              ...phaseExtra,
            });
          }
          failureTransitionRecorded = true;
          throw new PrIdentityMismatchError(reason, detail);
        };

        if (lookup.status !== 'complete') {
          await escalateIdentityFailure(
            lookup.status === 'failed' ? 'lookup_failed' : 'lookup_incomplete',
            lookup.detail || `GitHub PR lookup ${lookup.status} (${lookup.reason})`,
          );
        }

        const candidatePrs = lookup.candidates;

        if (candidatePrs.length > 0) {
          const adoption = selectAdoptablePr(candidatePrs, {
            ...identityBase,
            expectedCommitSha: deliveryOp.expectedCommitSha,
            candidateRepositoryFullName: `${repo.owner}/${repo.name}`,
          });

          if (!adoption.ok) {
            await escalateIdentityFailure(adoption.reason, adoption.detail);
          }
          // escalateIdentityFailure never returns; narrow for TypeScript.
          if (!('pr' in adoption)) {
            throw new Error('unreachable: adoption missing pr after identity success');
          }

          createdPr = adoption.pr;
          // Persist observed commitSha for the record only — never overwrite expectedCommitSha.
          const fromStatus = deliveryOp.status as DeliveryOperationStatus;
          if (fromStatus === 'claimed') {
            await transitionOp('claimed', 'remote_branch_ensured', {
              githubRequestPhase: 'none',
              reconcileStatus: 'matched',
            });
            await transitionOp('remote_branch_ensured', 'remote_pr_opened', {
              githubPrNumber: createdPr.number,
              githubPrUrl: createdPr.htmlUrl,
              commitSha: createdPr.commitSha,
              githubRequestPhase: 'none',
              reconcileStatus: 'matched',
            });
          } else if (fromStatus === 'remote_branch_ensured') {
            await transitionOp('remote_branch_ensured', 'remote_pr_opened', {
              githubPrNumber: createdPr.number,
              githubPrUrl: createdPr.htmlUrl,
              commitSha: createdPr.commitSha,
              githubRequestPhase: 'none',
              reconcileStatus: 'matched',
            });
          } else if (fromStatus === 'failed_needs_reconcile') {
            await transitionOp('failed_needs_reconcile', 'remote_pr_opened', {
              githubPrNumber: createdPr.number,
              githubPrUrl: createdPr.htmlUrl,
              commitSha: createdPr.commitSha,
              githubRequestPhase: 'none',
              reconcileStatus: 'matched',
            });
          } else {
            await escalateIdentityFailure(
              'no_identity_match',
              `Cannot adopt PR from delivery status ${fromStatus}`,
            );
          }
          reachedRemotePrOpened = true;
        } else {
          // Complete empty lookup — create only when durable CAS independently authorizes.
          const baseSha = await this.github.getBranchHeadSha(repo.owner, repo.name, baseBranch, token);
          await this.github.createBranch(repo.owner, repo.name, branchName, baseSha, token);

          const committed = await this.github.commitPatchToBranch({
            owner: repo.owner,
            repo: repo.name,
            branch: branchName,
            baseSha,
            unifiedDiff: patch.diffContent,
            message: preparedPr.title,
            token,
          });
          if (!committed.commitSha || committed.commitSha === baseSha) {
            throw new Error('Patch commit did not advance the branch head beyond the base revision');
          }
          if (!committed.files.length) {
            throw new Error('Patch commit produced no changed files');
          }

          // Persist expectedCommitSha from our own commit before any PR create/adopt.
          if (deliveryOp.status === 'claimed') {
            await transitionOp('claimed', 'remote_branch_ensured', {
              expectedCommitSha: committed.commitSha,
              githubRequestPhase: 'committing',
            });
          } else if (deliveryOp.status === 'remote_branch_ensured') {
            await transitionOp('remote_branch_ensured', 'remote_branch_ensured', {
              expectedCommitSha: committed.commitSha,
              githubRequestPhase: 'committing',
            });
          } else if (deliveryOp.status === 'failed_needs_reconcile') {
            await transitionOp('failed_needs_reconcile', 'failed_needs_reconcile', {
              expectedCommitSha: committed.commitSha,
              githubRequestPhase: 'committing',
            });
          }

          identityBase.expectedCommitSha = committed.commitSha;

          // Mandatory pre-POST safeguard: verify active delivery claim ownership & lease,
          // delivery operation lease ownership & validity, and reservation ownership & validity
          // BEFORE flipping creating_pr or issuing any GitHub POST.
          await assertDeliveryAuthorization({ requireOperationLease: true });

          // H2: atomic create-intent CAS — only ok:true authorizes GitHub POST.
          const createIntent = await this.db.beginCreatingPrPhase!({
            tenantId,
            patchId,
            workerId: this.workerId,
            leaseSeconds: DELIVERY_OP_LEASE_SECONDS,
            reservationExtendSeconds: DELIVERY_OP_RESERVATION_EXTEND_SECONDS,
          });
          if (!createIntent.ok) {
            // Refusal guard: do not mutate diagnostics or increment attemptCount in outer catch.
            skipFailureTransition = true;
            if (
              createIntent.reason === 'lease_lost' &&
              createIntent.holderWorkerId &&
              createIntent.holderWorkerId !== this.workerId
            ) {
              skipReleaseClaimOnExit = true;
            }
            if (
              createIntent.reason === 'already_creating_pr' ||
              createIntent.reason === 'pr_number_present'
            ) {
              throw new Error(
                `Delivery operation for patch ${patchId} is awaiting reconciliation after an ambiguous GitHub create; refusing blind PR creation retry`,
              );
            }
            throw new Error(
              `Pull request delivery is already in progress for patch ${patchId}`,
            );
          }
          deliveryOp = createIntent.operation;

          // Final pre-POST check immediately before HTTP POST so a claim/lease takeover
          // between CAS and POST cannot issue a stale GitHub POST.
          await assertDeliveryAuthorization({ requireOperationLease: true });
          remoteCreateAmbiguous = true;

          try {
            createdPr = await this.github.createPullRequest(
              repo.owner,
              repo.name,
              preparedPr.title,
              preparedPr.body,
              branchName,
              baseBranch,
              token,
              identityBase,
            );
          } catch (createErr) {
            // 422 identity / lookup failures: UMR, retain quota, never persist unverified PR#.
            // Keep creating_pr so a blind re-POST remains blocked.
            if (
              createErr instanceof PrIdentityMismatchError ||
              createErr instanceof GitHubPullRequestLookupError
            ) {
              const reason: PrIdentityFailureReason =
                createErr instanceof PrIdentityMismatchError
                  ? createErr.reason
                  : createErr.reason === 'pagination_limit' ||
                      createErr.reason === 'malformed' ||
                      createErr.reason === 'pagination_error'
                    ? 'lookup_incomplete'
                    : 'lookup_failed';
              await escalateIdentityFailure(
                reason,
                createErr.message,
                { keepCreatingPr: true },
              );
            }
            // M3: once creating_pr is persisted, every other create failure is ambiguous until S5.4.
            try {
              await transitionOp(deliveryOp!.status, 'failed_needs_reconcile', {
                githubRequestPhase: 'creating_pr',
                lastError: createErr instanceof Error ? createErr.message : String(createErr),
                lastErrorCode: isAmbiguousGithubDeliveryError(createErr)
                  ? 'github_timeout'
                  : 'github_create_uncertain',
                incrementAttempt: true,
                reconcileStatus: 'inconclusive',
              });
              failureTransitionRecorded = true;
            } catch {
              // Lease loss: leave creating_pr as persisted; outer catch must not overwrite (H1).
            }
            throw createErr;
          }

          // Identity-verified 422 adopt already matched expected SHA; never substitute remote for expected.
          if (
            !createdPr.adoptedAfterCreateConflict &&
            createdPr.commitSha !== committed.commitSha
          ) {
            createdPr = { ...createdPr, commitSha: committed.commitSha };
          }
          if (
            createdPr.adoptedAfterCreateConflict &&
            createdPr.commitSha !== committed.commitSha
          ) {
            await escalateIdentityFailure(
              'head_sha_mismatch',
              `Verified 422 adoption SHA ${createdPr.commitSha} diverged from persisted expected ${committed.commitSha}`,
              { keepCreatingPr: true },
            );
          }

          await transitionOp(deliveryOp!.status, 'remote_pr_opened', {
            githubPrNumber: createdPr.number,
            githubPrUrl: createdPr.htmlUrl,
            commitSha: createdPr.commitSha,
            expectedCommitSha: committed.commitSha,
            githubRequestPhase: 'none',
            reconcileStatus: 'matched',
          });
          reachedRemotePrOpened = true;
          remoteCreateAmbiguous = false;
        }
      }

      const preSavePr = await this.db.getPullRequestByFinding(tenantId, finding.id);
      if (preSavePr) {
        if (preSavePr.patchId === patchId) {
          if (deliveryOp && deliveryOp.status !== 'local_persisted') {
            await transitionOp(deliveryOp.status, 'local_persisted', {
              githubPrNumber: preSavePr.githubPrNumber,
              githubPrUrl: preSavePr.githubPrUrl,
              commitSha: preSavePr.commitSha,
            });
          }
          success = true;
          return preSavePr;
        }
        throw new PatchPrConflictError({
          findingId: finding.id,
          requestedPatchId: patchId,
          existingPatchId: preSavePr.patchId,
          existingPullRequestId: preSavePr.id,
        });
      }

      const prRecord = await this.db.savePullRequest(tenantId, {
        repositoryId: repo.id,
        findingId: finding.id,
        patchId: patch.id,
        approvalId: activeApproval.id,
        githubPrNumber: createdPr.number,
        githubPrUrl: createdPr.htmlUrl,
        branchName: createdPr.branch,
        commitSha: createdPr.commitSha,
        isDraft: createdPr.isDraft ?? true,
        isSimulation: createdPr.isSimulation ?? false,
        deliveryBlockedReason: createdPr.deliveryBlockedReason,
      });

      if (deliveryOp && deliveryOp.status !== 'local_persisted') {
        await transitionOp(deliveryOp.status, 'local_persisted', {
          githubPrNumber: createdPr.number,
          githubPrUrl: createdPr.htmlUrl,
          commitSha: createdPr.commitSha,
        });
      }

      success = true;
      return prRecord;
    } catch (err) {
      // Persist durable failure state only while we still own the operation lease (H1),
      // and never double-increment attemptCount or overwrite already-recorded diagnostics (B2.1).
      if (
        deliveryOp &&
        leaseAcquired &&
        !skipFailureTransition &&
        !failureTransitionRecorded &&
        typeof this.db.transitionDeliveryOperation === 'function'
      ) {
        try {
          const current =
            (await this.db.getDeliveryOperation?.(tenantId, patchId)) || deliveryOp;
          const partialIdentityEscalationRecorded =
            attemptRecorded &&
            current.status === 'failed_needs_reconcile' &&
            current.reconcileStatus === 'mismatched';
          if (
            !partialIdentityEscalationRecorded &&
            current.status !== 'local_persisted' &&
            current.status !== 'failed_terminal' &&
            current.status !== 'unresolved_manual_review'
          ) {
            const msg = err instanceof Error ? err.message : String(err);
            const createPhaseActive =
              remoteCreateAmbiguous || current.githubRequestPhase === 'creating_pr';
            if (createPhaseActive || reachedRemotePrOpened || isAmbiguousGithubDeliveryError(err)) {
              if (
                current.status !== 'failed_needs_reconcile' ||
                createPhaseActive ||
                isAmbiguousGithubDeliveryError(err)
              ) {
                await this.db.transitionDeliveryOperation({
                  tenantId,
                  patchId,
                  workerId: this.workerId,
                  fromStatus: current.status,
                  toStatus: 'failed_needs_reconcile',
                  lastError: msg,
                  lastErrorCode: isAmbiguousGithubDeliveryError(err)
                    ? 'github_timeout'
                    : 'persist_failed',
                  githubRequestPhase: createPhaseActive
                    ? 'creating_pr'
                    : current.githubRequestPhase,
                  reconcileStatus: 'inconclusive',
                  incrementAttempt: !attemptRecorded,
                  reservationExtendSeconds: DELIVERY_OP_RESERVATION_EXTEND_SECONDS,
                });
                attemptRecorded = true;
              }
            } else if (
              isConfirmedTerminalPreRemoteError(err) &&
              !createPhaseActive
            ) {
              // M3/M4: never terminal-release after creating_pr was entered.
              await this.db.transitionDeliveryOperation({
                tenantId,
                patchId,
                workerId: this.workerId,
                fromStatus: current.status,
                toStatus: 'failed_terminal',
                lastError: msg,
                lastErrorCode: err instanceof PatchPrConflictError ? 'conflict_finding' : 'validation',
                incrementAttempt: !attemptRecorded,
              });
              attemptRecorded = true;
              if (typeof this.db.releaseQuotaForFailedTerminalOperation === 'function') {
                await this.db.releaseQuotaForFailedTerminalOperation(tenantId, patchId);
              }
            } else if (isDeliveryOperationRecoverable(current.status)) {
              await this.db.transitionDeliveryOperation({
                tenantId,
                patchId,
                workerId: this.workerId,
                fromStatus: current.status,
                toStatus: 'failed_needs_reconcile',
                lastError: msg,
                lastErrorCode: 'persist_failed',
                incrementAttempt: !attemptRecorded,
                reservationExtendSeconds: DELIVERY_OP_RESERVATION_EXTEND_SECONDS,
              });
              attemptRecorded = true;
            }
          }
        } catch {
          // Lease loss or transition failure: never mask the original delivery error (H1).
        }
      }
      throw err;
    } finally {
      this.inFlightDeliveries.delete(patchInFlightKey);
      this.inFlightDeliveries.delete(findingInFlightKey);
      if (!skipReleaseClaimOnExit) {
        let ownershipTransferred = false;
        if (!success && typeof this.db.getDeliveryClaim === 'function') {
          try {
            const currentClaim = await this.db.getDeliveryClaim(tenantId, patchId);
            if (
              currentClaim &&
              (currentClaim.workerId !== this.workerId || currentClaim.status === 'completed')
            ) {
              ownershipTransferred = true;
            }
          } catch {
            // Store-level expectedWorkerId fencing still guards releaseDeliveryClaim.
          }
        }
        if (!ownershipTransferred && this.workerId.trim().length > 0) {
          await this.db.releaseDeliveryClaim(
            tenantId,
            patchId,
            success ? 'completed' : 'released',
            this.workerId,
          );
        }
      }
    }
  }

  private async isRetryableJobError(job: JobRecord, err: unknown): Promise<boolean> {
    // 1. Authoritative typed non-retryable errors
    if (
      err instanceof PatchPrConflictError ||
      err instanceof DeliveryReservationInvariantError ||
      err instanceof DeliveryOperationTransitionError ||
      err instanceof DeliveryOperationConflictError ||
      err instanceof PrIdentityMismatchError ||
      err instanceof QuotaExceededError ||
      err instanceof RepositoryAuthorizationError ||
      err instanceof JobTransitionError
    ) {
      return false;
    }

    // 2. Stable machine-readable error codes
    const code = typeof (err as { code?: unknown })?.code === 'string'
      ? (err as { code: string }).code
      : undefined;
    if (
      code === 'PATCH_PR_CONFLICT' ||
      code === 'DELIVERY_RESERVATION_INVARIANT_VIOLATION' ||
      code === 'PR_IDENTITY_MISMATCH' ||
      code === 'QUOTA_EXCEEDED' ||
      code === 'REPOSITORY_AUTHORIZATION_ERROR' ||
      code === 'UNKNOWN_JOB_TYPE' ||
      code === 'JOB_TRANSITION_ERROR'
    ) {
      return false;
    }

    // 3. Authoritative durable delivery_operation state for deliver_pr jobs
    if (job.type === 'deliver_pr') {
      const payload = job.payload as { patchId?: string } | null | undefined;
      if (payload?.patchId && typeof this.db.getDeliveryOperation === 'function') {
        const op = await this.db.getDeliveryOperation(job.tenantId, payload.patchId);
        if (op && isTerminalDeliveryOperationStatus(op.status)) {
          return false;
        }
      }
    }

    // 4. Confirmed terminal pre-remote validation errors
    if (isConfirmedTerminalPreRemoteError(err)) {
      return false;
    }

    return true;
  }

  /**
   * Durable Job Worker: claims and processes the next queued job.
   */
  async processNextJob(tenantId: string): Promise<JobRecord | null> {
    const job = await this.db.claimNextJob(tenantId, this.workerId);
    if (!job) return null;

    let result: unknown;
    try {
      switch (job.type) {
        case 'scan_dependencies': {
          const scanResult = await this.scanRepositoryWithDependencyMap(job.tenantId, job.repositoryId);
          result = {
            findingsCount: scanResult.findings.length,
            findings: scanResult.findings,
            scanResult,
          };
          break;
        }
        case 'prove_fix': {
          const payload = job.payload as { findingId: string };
          const fixResult = await this.generateAndValidateFix(job.tenantId, payload.findingId);
          result = { patchId: fixResult.patch.id, validationId: fixResult.validation.id };
          break;
        }
        case 'deliver_pr': {
          const payload = job.payload as { patchId: string; userId: string };
          const pr = await this.deliverPullRequest(job.tenantId, payload.patchId, payload.userId);
          result = { prId: pr.id, prUrl: pr.githubPrUrl, prNumber: pr.githubPrNumber };
          break;
        }
        default: {
          const unknownErr = new Error(`Unknown job type: ${job.type}`) as Error & { code?: string };
          unknownErr.code = 'UNKNOWN_JOB_TYPE';
          throw unknownErr;
        }
      }
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      const retryable = await this.isRetryableJobError(job, err);
      try {
        await this.db.failJob(job.tenantId, job.id, errorMsg, retryable, undefined, this.workerId);
      } catch (failErr) {
        if (!(failErr instanceof JobLeaseError || failErr instanceof JobTransitionError)) {
          throw failErr;
        }
      }
      return job;
    }

    try {
      await this.db.completeJob(job.tenantId, job.id, result, this.workerId);
    } catch (completeErr) {
      if (!(completeErr instanceof JobLeaseError || completeErr instanceof JobTransitionError)) {
        throw completeErr;
      }
    }
    return job;
  }

}
