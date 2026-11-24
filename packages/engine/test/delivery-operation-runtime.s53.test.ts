import fs from 'fs';
import path from 'path';
import os from 'os';
import { createTwoFilesPatch } from 'diff';
import { PatchversionDatabase } from '../src/db/database';
import { GitHubClient } from '../src/github/client';
import { OfflineMockTransport } from '../src';
import { WorkflowOrchestrator } from '../src/jobs/orchestrator';
import {
  generatePrIdentityMarker,
  embedPrIdentityMarker,
  PrIdentityMismatchError,
} from '../src/pr-bot/identity-marker';
import { shouldRetainQuotaAgainstDeliveryOperation } from '../src/db/delivery-operation';

describe('S5.3 PR identity adopt verification (runtime)', () => {
  let tmpDir: string;
  let db: PatchversionDatabase;
  let github: GitHubClient;
  let orchestrator: WorkflowOrchestrator;
  let prCreateCount: number;
  let prGetCount: number;

  const tenantId = 'ten_s53';
  const userId = 'usr_s53';
  const repoId = 'repo_s53';
  const findingId = 'finding_s53';
  const patchId = 'patch_s53_a';
  const branchName = 'patchversion/lodash-2.0.0';
  const expectedSha = 'commit_s53_ours';

  function seedApprovedPatch(id: string, content: string) {
    const sampleDiff = createTwoFilesPatch('a/index.js', 'b/index.js', 'old\n', content);
    const patch = db.savePatch(tenantId, findingId, sampleDiff, undefined, id);
    db.saveValidation(tenantId, patch.id, {
      status: 'passed',
      proof: {
        id: `proof_${id}`,
        changeId: 'change_s53',
        repoId,
        baselineResult: { passed: 1, failed: 0, total: 1, output: 'PASS', exitCode: 0 },
        redResult: { passed: 0, failed: 1, total: 1, output: 'FAIL', exitCode: 1 },
        greenResult: { passed: 1, failed: 0, total: 1, output: 'PASS', exitCode: 0 },
        fixDiff: sampleDiff,
        fixedFiles: ['index.js'],
        coverageVerified: 1,
        coverageTotal: 1,
        unverifiable: [],
        producedAt: new Date().toISOString(),
        sandboxType: 'local-process',
        durationMs: 100,
      },
      executionLogs: 'ok',
      durationMs: 100,
    });
    orchestrator.approvePatch(tenantId, patch.id, userId, patch.diffHash);
  }

  function reservationFor(p: string) {
    const data = (
      db as unknown as {
        data: { prQuotaReservations: Record<string, { status: string; patchId: string }> };
      }
    ).data;
    return Object.values(data.prQuotaReservations || {}).find((r) => r.patchId === p);
  }

  function matchingRemotePr(overrides: Record<string, unknown> = {}) {
    return {
      number: 77,
      url: 'https://api.github.com/repos/acme/app/pulls/77',
      htmlUrl: 'https://github.com/acme/app/pull/77',
      branch: branchName,
      baseBranch: 'main',
      commitSha: expectedSha,
      title: 't',
      body: embedPrIdentityMarker('remote body', tenantId, patchId),
      state: 'open' as const,
      isDraft: true,
      isSimulation: false,
      ...overrides,
    };
  }

  function completeLookup(candidates: ReturnType<typeof matchingRemotePr>[]) {
    return { status: 'complete' as const, candidates, pagesFetched: 1 };
  }

  /** Seed remote_branch_ensured with persisted expected SHA, then expire claim/lease for retry. */
  function seedBranchEnsuredWithExpectedSha(sha: string = expectedSha) {
    db.ensureDeliveryOperation({
      tenantId,
      patchId,
      branchName,
      githubInstallationId: 99,
    });
    db.claimDelivery(tenantId, patchId, 'worker_seed', 180);
    db.acquireDeliveryOperationLease({
      tenantId,
      patchId,
      workerId: 'worker_seed',
      leaseSeconds: 180,
    });
    db.transitionDeliveryOperation({
      tenantId,
      patchId,
      workerId: 'worker_seed',
      fromStatus: 'claimed',
      toStatus: 'remote_branch_ensured',
      expectedCommitSha: sha,
    });
    const ops = (
      db as unknown as {
        data: {
          deliveryOperations: Record<string, { leaseExpiresAt?: string; workerId?: string }>;
          deliveryClaims: Record<string, { expiresAt?: string; status?: string }>;
        };
      }
    ).data;
    ops.deliveryOperations[patchId].leaseExpiresAt = new Date(Date.now() - 1000).toISOString();
    ops.deliveryOperations[patchId].workerId = undefined;
    if (ops.deliveryClaims[patchId]) {
      ops.deliveryClaims[patchId].expiresAt = new Date(Date.now() - 1000).toISOString();
      ops.deliveryClaims[patchId].status = 'released';
    }
    (db as unknown as { save: () => void }).save();
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 's53-runtime-'));
    db = new PatchversionDatabase(tmpDir);
    prCreateCount = 0;
    prGetCount = 0;

    github = new GitHubClient(
      { appId: '1', privateKey: 'x', webhookSecret: 's' },
      new OfflineMockTransport(),
    );
    jest.spyOn(github, 'isConfigured').mockReturnValue(false);
    jest.spyOn(github, 'getBranchHeadSha').mockResolvedValue('base_sha_s53');
    jest.spyOn(github, 'createBranch').mockResolvedValue(undefined as never);
    jest.spyOn(github, 'commitPatchToBranch').mockResolvedValue({
      commitSha: expectedSha,
      files: ['index.js'],
    } as never);
    jest.spyOn(github, 'findPullRequestsByBranch').mockImplementation(async () => {
      prGetCount += 1;
      return { status: 'complete' as const, candidates: [], pagesFetched: 1 };
    });
    jest.spyOn(github, 'findPullRequestByBranch').mockResolvedValue(null);
    jest.spyOn(github, 'createPullRequest').mockImplementation(async (_o, _r, _t, body) => {
      prCreateCount += 1;
      return {
        number: 42,
        url: 'https://api.github.com/repos/acme/app/pulls/42',
        htmlUrl: 'https://github.com/acme/app/pull/42',
        branch: branchName,
        baseBranch: 'main',
        commitSha: expectedSha,
        title: 't',
        body,
        state: 'open' as const,
        isDraft: true,
        isSimulation: false,
      };
    });

    orchestrator = new WorkflowOrchestrator(db, github, undefined, { workerId: 'worker_s53' });

    db.createTenant('S53', tenantId);
    db.updateTenantPlan(tenantId, 'developer');
    db.createUser(tenantId, 's53@example.com', 'owner', 's53', undefined, userId);
    const inst = db.saveInstallation(tenantId, 99, 'acme');
    db.saveRepository(tenantId, inst.id, {
      id: repoId,
      githubRepoId: 99,
      fullName: 'acme/app',
      owner: 'acme',
      name: 'app',
      defaultBranch: 'main',
      isPrivate: false,
      isDemo: true,
    });
    const change = {
      id: 'change_s53',
      packageName: 'lodash',
      ecosystem: 'npm' as const,
      fromVersion: '1.0.0',
      toVersion: '2.0.0',
      detectedAt: new Date().toISOString(),
      source: 'registry' as const,
      sourceUrl: 'https://example.com',
      rawNotes: 'break',
      classification: {
        isBreaking: true,
        confidence: 1,
        affectedExports: [],
        reason: 'break',
      },
      severity: 'breaking' as const,
    };
    db.saveFinding(tenantId, repoId, {
      id: findingId,
      packageName: 'lodash',
      fromVersion: '1.0.0',
      toVersion: '2.0.0',
      isBreaking: true,
      changeRecord: change,
      impactAnalysis: {
        changeId: change.id,
        repoId,
        affectedCallSites: [],
        unaffectedCallSites: [],
        coveragePercent: 100,
        analyzedAt: new Date().toISOString(),
      },
      status: 'validated',
    });
    seedApprovedPatch(patchId, 'new-a\n');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('create path embeds canonical marker and persists expectedCommitSha from own commit', async () => {
    const pr = await orchestrator.deliverPullRequest(tenantId, patchId, userId);
    expect(prCreateCount).toBe(1);
    expect(pr.githubPrNumber).toBe(42);
    const createMock = github.createPullRequest as jest.Mock;
    const body = createMock.mock.calls[0][3] as string;
    expect(body).toContain(generatePrIdentityMarker(tenantId, patchId));
    const op = db.getDeliveryOperation(tenantId, patchId)!;
    expect(op.expectedCommitSha).toBe(expectedSha);
    expect(op.status).toBe('local_persisted');
  });

  test('correct marker + exact SHA permits adoption without POST', async () => {
    seedBranchEnsuredWithExpectedSha();
    (github.findPullRequestsByBranch as jest.Mock).mockImplementation(async () => {
      prGetCount += 1;
      return completeLookup([matchingRemotePr()]);
    });

    const pr = await orchestrator.deliverPullRequest(tenantId, patchId, userId);
    expect(prCreateCount).toBe(0);
    expect(prGetCount).toBeGreaterThan(0);
    expect(pr.githubPrNumber).toBe(77);
    const op = db.getDeliveryOperation(tenantId, patchId)!;
    expect(op.expectedCommitSha).toBe(expectedSha);
    expect(op.commitSha).toBe(expectedSha);
    expect(op.status).toBe('local_persisted');
    expect(op.reconcileStatus).toBe('matched');
  });

  test('expected SHA cannot be overwritten by observed remote SHA on adopt', async () => {
    const persistedExpected = 'commit_persisted_ours';
    seedBranchEnsuredWithExpectedSha(persistedExpected);

    const remoteSha = 'commit_remote_different';
    (github.findPullRequestsByBranch as jest.Mock).mockResolvedValue(
      completeLookup([
        matchingRemotePr({
          commitSha: remoteSha,
          body: embedPrIdentityMarker('remote', tenantId, patchId),
        }),
      ]),
    );

    await expect(orchestrator.deliverPullRequest(tenantId, patchId, userId)).rejects.toBeInstanceOf(
      PrIdentityMismatchError,
    );
    expect(prCreateCount).toBe(0);
    const op = db.getDeliveryOperation(tenantId, patchId)!;
    expect(op.expectedCommitSha).toBe(persistedExpected);
    expect(op.expectedCommitSha).not.toBe(remoteSha);
    expect(op.status).toBe('unresolved_manual_review');
    expect(shouldRetainQuotaAgainstDeliveryOperation(op)).toBe(true);
    expect(reservationFor(patchId)?.status).toBe('reserved');
  });

  test('legacy PR without marker → unresolved_manual_review, no POST, quota retained', async () => {
    seedBranchEnsuredWithExpectedSha();
    (github.findPullRequestsByBranch as jest.Mock).mockResolvedValue(
      completeLookup([matchingRemotePr({ body: 'legacy unmarked body' })]),
    );

    await expect(orchestrator.deliverPullRequest(tenantId, patchId, userId)).rejects.toBeInstanceOf(
      PrIdentityMismatchError,
    );
    expect(prCreateCount).toBe(0);
    const op = db.getDeliveryOperation(tenantId, patchId)!;
    expect(op.status).toBe('unresolved_manual_review');
    expect(op.lastErrorCode).toMatch(/pr_identity_missing_marker/);
    expect(shouldRetainQuotaAgainstDeliveryOperation(op)).toBe(true);
    expect(reservationFor(patchId)?.status).toBe('reserved');
  });

  test('missing expected SHA with candidate PR → manual review, no POST', async () => {
    (github.findPullRequestsByBranch as jest.Mock).mockResolvedValue(
      completeLookup([matchingRemotePr()]),
    );

    await expect(orchestrator.deliverPullRequest(tenantId, patchId, userId)).rejects.toBeInstanceOf(
      PrIdentityMismatchError,
    );
    expect(prCreateCount).toBe(0);
    const op = db.getDeliveryOperation(tenantId, patchId)!;
    expect(op.status).toBe('unresolved_manual_review');
    expect(op.expectedCommitSha).toBeUndefined();
    expect(shouldRetainQuotaAgainstDeliveryOperation(op)).toBe(true);
  });

  test('tenant mismatch retains quota and never POSTs', async () => {
    seedBranchEnsuredWithExpectedSha();
    (github.findPullRequestsByBranch as jest.Mock).mockResolvedValue(
      completeLookup([
        matchingRemotePr({
          body: embedPrIdentityMarker('stolen', 'ten_other', patchId),
        }),
      ]),
    );

    await expect(orchestrator.deliverPullRequest(tenantId, patchId, userId)).rejects.toBeInstanceOf(
      PrIdentityMismatchError,
    );
    expect(prCreateCount).toBe(0);
    const op = db.getDeliveryOperation(tenantId, patchId)!;
    expect(op.status).toBe('unresolved_manual_review');
    expect(reservationFor(patchId)?.status).toBe('reserved');
  });

  test('multiple candidate PRs refuse adoption and never POST', async () => {
    seedBranchEnsuredWithExpectedSha();
    (github.findPullRequestsByBranch as jest.Mock).mockResolvedValue(
      completeLookup([matchingRemotePr({ number: 1 }), matchingRemotePr({ number: 2 })]),
    );

    await expect(orchestrator.deliverPullRequest(tenantId, patchId, userId)).rejects.toBeInstanceOf(
      PrIdentityMismatchError,
    );
    expect(prCreateCount).toBe(0);
    expect(db.getDeliveryOperation(tenantId, patchId)!.status).toBe('unresolved_manual_review');
  });

  test('concurrent adoption attempts: lease/CAS still blocks second worker', async () => {
    db.ensureDeliveryOperation({
      tenantId,
      patchId,
      branchName,
      githubInstallationId: 99,
    });
    db.claimDelivery(tenantId, patchId, 'worker_s53', 180);
    db.acquireDeliveryOperationLease({
      tenantId,
      patchId,
      workerId: 'worker_s53',
      leaseSeconds: 180,
    });
    db.transitionDeliveryOperation({
      tenantId,
      patchId,
      workerId: 'worker_s53',
      fromStatus: 'claimed',
      toStatus: 'remote_branch_ensured',
      expectedCommitSha: expectedSha,
    });
    // Keep lease held by worker_s53 — second worker must fail.
    (github.findPullRequestsByBranch as jest.Mock).mockResolvedValue(
      completeLookup([matchingRemotePr()]),
    );

    const orchB = new WorkflowOrchestrator(db, github, undefined, { workerId: 'worker_s53_b' });
    await expect(orchB.deliverPullRequest(tenantId, patchId, userId)).rejects.toThrow(
      /already in progress/i,
    );
    expect(prCreateCount).toBe(0);
  });

  test('S5.2 creating_pr still refuses blind POST even when GET returns empty', async () => {
    seedBranchEnsuredWithExpectedSha();
    // Re-mark creating_pr under a short lease then expire for retry.
    db.claimDelivery(tenantId, patchId, 'worker_seed2', 180);
    db.acquireDeliveryOperationLease({
      tenantId,
      patchId,
      workerId: 'worker_seed2',
      leaseSeconds: 180,
    });
    db.transitionDeliveryOperation({
      tenantId,
      patchId,
      workerId: 'worker_seed2',
      fromStatus: 'remote_branch_ensured',
      toStatus: 'remote_branch_ensured',
      githubRequestPhase: 'creating_pr',
      expectedCommitSha: expectedSha,
    });
    const ops = (
      db as unknown as {
        data: {
          deliveryOperations: Record<string, { leaseExpiresAt?: string; workerId?: string }>;
          deliveryClaims: Record<string, { expiresAt?: string; status?: string }>;
        };
      }
    ).data;
    ops.deliveryOperations[patchId].leaseExpiresAt = new Date(Date.now() - 1000).toISOString();
    ops.deliveryOperations[patchId].workerId = undefined;
    if (ops.deliveryClaims[patchId]) {
      ops.deliveryClaims[patchId].expiresAt = new Date(Date.now() - 1000).toISOString();
      ops.deliveryClaims[patchId].status = 'released';
    }
    (db as unknown as { save: () => void }).save();

    (github.findPullRequestsByBranch as jest.Mock).mockResolvedValue(completeLookup([]));

    await expect(orchestrator.deliverPullRequest(tenantId, patchId, userId)).rejects.toThrow(
      /awaiting reconciliation/i,
    );
    expect(prCreateCount).toBe(0);
  });
});
