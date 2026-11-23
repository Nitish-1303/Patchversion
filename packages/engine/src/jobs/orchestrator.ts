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
import { GitHubClient, CreatedPullRequest } from '../github/client';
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
  QuotaExceededError,
  startOfUtcMonth,
} from '../billing/quota';
import { PatchPrConflictError } from './delivery-errors';

export { PatchPrConflictError } from './delivery-errors';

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
    this.workerId = options?.workerId ?? `worker_${process.pid}`;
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

    // B8: enforce monthly PR quota before accepting delivery work
    const tenant = await this.db.getTenant(tenantId);
    if (!tenant) throw new Error(`Tenant ${tenantId} not found`);
    const usedThisMonth =
      typeof this.db.getMonthlyPullRequestCount === 'function'
        ? await this.db.getMonthlyPullRequestCount(tenantId, startOfUtcMonth())
        : 0;
    try {
      assertMonthlyPrQuotaAvailable({ plan: tenant.plan, usedThisMonth });
    } catch (err) {
      if (err instanceof QuotaExceededError) throw err;
      throw err;
    }

    const claimed = await this.db.claimDelivery(tenantId, patchId, this.workerId);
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
      throw new Error(`Pull request delivery is already in progress for patch ${patchId}`);
    }
    this.inFlightDeliveries.add(patchInFlightKey);
    this.inFlightDeliveries.add(findingInFlightKey);
    let success = false;

    try {
      // Re-check quota inside the claim window to reduce concurrent oversubscribe races.
      const usedAfterClaim =
        typeof this.db.getMonthlyPullRequestCount === 'function'
          ? await this.db.getMonthlyPullRequestCount(tenantId, startOfUtcMonth())
          : usedThisMonth;
      assertMonthlyPrQuotaAvailable({ plan: tenant.plan, usedThisMonth: usedAfterClaim });

      const finding = await this.db.getFinding(tenantId, patch.findingId);
      if (!finding) throw new Error(`Finding ${patch.findingId} not found`);

      const repo = await this.db.getRepository(tenantId, finding.repositoryId);
      if (!repo) throw new Error(`Repository ${finding.repositoryId} not found`);

      // Verify active explicit approval
      const activeApproval = await this.db.getActiveApproval(tenantId, patchId);
      if (!activeApproval) {
        throw new Error('Cannot deliver pull request: patch lacks valid explicit human approval');
      }

      // Verify diff hash hasn't drifted
      if (activeApproval.diffHashAtApproval !== patch.diffHash) {
        throw new Error('Approval is stale: diff hash has drifted since approval was given');
      }

      const validation = await this.db.getValidationByPatch(tenantId, patchId);
      if (!validation || validation.status !== 'passed' || !validation.proof) {
        throw new Error('Cannot deliver PR: patch does not have a verified passing validation');
      }

      // Prepare PR title and body with real evidence
      const preparedPr = this.prBot.preparePR(
        finding.changeRecord,
        finding.impactAnalysis,
        validation.proof,
      );

      const branchName = `patchversion/${finding.packageName}-${finding.toVersion}`;
      const baseBranch = repo.defaultBranch || 'main';

      // Get GitHub installation token if available
      const inst = await this.db.getInstallation(tenantId, repo.installationId);
      if (inst && inst.status !== 'active') {
        throw new Error(`Cannot deliver pull request: GitHub App installation is not active or has been deleted for repository ${repo.fullName}`);
      }
      if (!inst && !repo.isDemo && this.github.isConfigured()) {
        throw new Error(`Cannot deliver pull request: GitHub App installation not found for repository ${repo.fullName}`);
      }
      const token = (inst && this.github.isConfigured()) ? await this.github.getInstallationToken(inst.githubInstallationId) : '';

      // Reconcile existing PR for repo and head branch on GitHub before creating
      const existingGitHubPr = await this.github.findPullRequestByBranch(repo.owner, repo.name, branchName, token);
      let createdPr: CreatedPullRequest;

      if (existingGitHubPr) {
        // Confirm repo and head branch before adopting
        if (existingGitHubPr.branch !== branchName) {
          throw new Error(`Mismatched PR branch on GitHub: expected ${branchName}, found ${existingGitHubPr.branch}`);
        }
        if (existingGitHubPr.baseBranch && existingGitHubPr.baseBranch !== baseBranch) {
          throw new Error(`Mismatched PR base branch on GitHub: expected ${baseBranch}, found ${existingGitHubPr.baseBranch}`);
        }
        if (existingGitHubPr.state === 'closed') {
          existingGitHubPr.deliveryBlockedReason = 'Closed on GitHub';
        }
        // Existing PR must already contain a distinct patch commit (not just base).
        const baseSha = await this.github.getBranchHeadSha(repo.owner, repo.name, baseBranch, token);
        if (!existingGitHubPr.commitSha || existingGitHubPr.commitSha === baseSha) {
          throw new Error(
            'Existing draft PR head matches base revision and does not contain a migration patch commit',
          );
        }
        createdPr = existingGitHubPr;
      } else {
        // Create branch from HEAD, commit the actual patch, then open draft PR.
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

        // Create real GitHub Pull Request (handles 422 internally if PR already exists)
        createdPr = await this.github.createPullRequest(
          repo.owner,
          repo.name,
          preparedPr.title,
          preparedPr.body,
          branchName,
          baseBranch,
          token,
        );

        if (createdPr.commitSha !== committed.commitSha) {
          // Prefer the verified patch commit SHA we just created.
          createdPr = { ...createdPr, commitSha: committed.commitSha };
        }
      }

      // Last-chance finding gate: sibling may have finished while we were on GitHub.
      // (May leave an orphan GitHub PR/branch if we already opened one — documented residual.)
      const preSavePr = await this.db.getPullRequestByFinding(tenantId, finding.id);
      if (preSavePr) {
        if (preSavePr.patchId === patchId) {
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

      // Save persistent Pull Request record idempotently without duplicate approval consumption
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

      success = true;
      return prRecord;
    } finally {
      this.inFlightDeliveries.delete(patchInFlightKey);
      this.inFlightDeliveries.delete(findingInFlightKey);
      await this.db.releaseDeliveryClaim(tenantId, patchId, success ? 'completed' : 'released');
    }
  }

  /**
   * Durable Job Worker: claims and processes the next queued job.
   */
  async processNextJob(tenantId: string): Promise<JobRecord | null> {
    const job = await this.db.claimNextJob(tenantId, this.workerId);
    if (!job) return null;

    try {
      switch (job.type) {
        case 'scan_dependencies': {
          const scanResult = await this.scanRepositoryWithDependencyMap(job.tenantId, job.repositoryId);
          await this.db.completeJob(job.tenantId, job.id, {
            findingsCount: scanResult.findings.length,
            findings: scanResult.findings,
            scanResult,
          });
          break;
        }
        case 'prove_fix': {
          const payload = job.payload as { findingId: string };
          const result = await this.generateAndValidateFix(job.tenantId, payload.findingId);
          await this.db.completeJob(job.tenantId, job.id, { patchId: result.patch.id, validationId: result.validation.id });
          break;
        }
        case 'deliver_pr': {
          const payload = job.payload as { patchId: string; userId: string };
          const pr = await this.deliverPullRequest(job.tenantId, payload.patchId, payload.userId);
          await this.db.completeJob(job.tenantId, job.id, { prId: pr.id, prUrl: pr.githubPrUrl, prNumber: pr.githubPrNumber });
          break;
        }
        default:
          throw new Error(`Unknown job type: ${job.type}`);
      }
      return job;
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      await this.db.failJob(job.tenantId, job.id, errorMsg, true);
      return job;
    }
  }

}
