import fs from 'fs';
import path from 'path';
import os from 'os';
import { createTwoFilesPatch } from 'diff';
import { PatchversionDatabase } from '../src/db/database';
import {
  GitHubClient,
  parseGitHubNextLink,
  PULL_REQUEST_LOOKUP_MAX_PAGES,
  type CreatedPullRequest,
} from '../src/github/client';
import { OfflineMockTransport } from '../src';
import { WorkflowOrchestrator } from '../src/jobs/orchestrator';
import {
  embedPrIdentityMarker,
  generatePrIdentityMarker,
  PrIdentityMismatchError,
  verifyCandidatePrIdentity,
} from '../src/pr-bot/identity-marker';
import { shouldRetainQuotaAgainstDeliveryOperation } from '../src/db/delivery-operation';
import { isQualifiedIsolationActive } from '../src/sandbox/provider-adapter';

/**
 * S5.3 remediation: 422 identity gate, fail-closed lookup, pagination, production metadata.
 * Includes orchestrator → GitHub client → 422 recovery path (not helpers alone).
 */
describe('S5.3 remediation — 422 identity + fail-closed lookup', () => {
  let tmpDir: string;
  let db: PatchversionDatabase;
  let github: GitHubClient;
  let orchestrator: WorkflowOrchestrator;
  let transportFetch: jest.Mock;
  let postCount: number;

  const tenantId = 'ten_s53r';
  const userId = 'usr_s53r';
  const repoId = 'repo_s53r';
  const findingId = 'finding_s53r';
  const patchId = 'patch_s53r_a';
  const branchName = 'patchversion/lodash-2.0.0';
  const expectedSha = 'commit_s53r_ours';

  function matchingPr(overrides: Partial<CreatedPullRequest> = {}): CreatedPullRequest {
    return {
      number: 88,
      url: 'https://api.github.com/repos/acme/app/pulls/88',
      htmlUrl: 'https://github.com/acme/app/pull/88',
      branch: branchName,
      baseBranch: 'main',
      commitSha: expectedSha,
      title: 't',
      body: embedPrIdentityMarker('body', tenantId, patchId),
      state: 'open',
      isDraft: true,
      ...overrides,
    };
  }

  function seedApprovedPatch() {
    const sampleDiff = createTwoFilesPatch('a/index.js', 'b/index.js', 'old\n', 'new-r\n');
    const patch = db.savePatch(tenantId, findingId, sampleDiff, undefined, patchId);
    db.saveValidation(tenantId, patch.id, {
      status: 'passed',
      proof: {
        id: `proof_${patchId}`,
        changeId: 'change_s53r',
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

  function githubJson(payload: unknown, init?: { status?: number; link?: string }) {
    const headers = {
      get: (name: string) => {
        const n = name.toLowerCase();
        if (n === 'link' && init?.link) return init.link;
        return null;
      },
    };
    return {
      ok: (init?.status ?? 200) >= 200 && (init?.status ?? 200) < 300,
      status: init?.status ?? 200,
      headers,
      json: async () => payload,
      text: async () => (typeof payload === 'string' ? payload : JSON.stringify(payload)),
    };
  }

  beforeEach(() => {
    expect(isQualifiedIsolationActive()).toBe(false);
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 's53r-'));
    db = new PatchversionDatabase(tmpDir);
    postCount = 0;

    transportFetch = jest.fn();
    const mockTransport = new OfflineMockTransport();
    (mockTransport as unknown as { fetch: typeof transportFetch }).fetch = transportFetch;

    github = new GitHubClient(
      { appId: '1', privateKey: 'x', webhookSecret: 's' },
      mockTransport,
    );
    // Demo path (isDemo) — production metadata not required unless we flip isConfigured+!isDemo.
    jest.spyOn(github, 'isConfigured').mockReturnValue(false);
    jest.spyOn(github, 'getBranchHeadSha').mockResolvedValue('base_sha_s53r');
    jest.spyOn(github, 'createBranch').mockResolvedValue(undefined as never);
    jest.spyOn(github, 'commitPatchToBranch').mockResolvedValue({
      commitSha: expectedSha,
      files: ['index.js'],
    } as never);

    // Empty pre-create lookup by default → create path.
    jest.spyOn(github, 'findPullRequestsByBranch').mockResolvedValue({
      status: 'complete',
      candidates: [],
      pagesFetched: 1,
    });

    orchestrator = new WorkflowOrchestrator(db, github, undefined, { workerId: 'worker_s53r' });

    db.createTenant('S53R', tenantId);
    db.updateTenantPlan(tenantId, 'developer');
    db.createUser(tenantId, 's53r@example.com', 'owner', 's53r', undefined, userId);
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
    db.saveFinding(tenantId, repoId, {
      id: findingId,
      packageName: 'lodash',
      fromVersion: '1.0.0',
      toVersion: '2.0.0',
      isBreaking: true,
      changeRecord: {
        id: 'change_s53r',
        packageName: 'lodash',
        ecosystem: 'npm',
        fromVersion: '1.0.0',
        toVersion: '2.0.0',
        detectedAt: new Date().toISOString(),
        source: 'registry',
        sourceUrl: 'https://example.com',
        rawNotes: 'break',
        classification: {
          isBreaking: true,
          confidence: 1,
          affectedExports: [],
          reason: 'break',
        },
        severity: 'breaking',
      },
      impactAnalysis: {
        changeId: 'change_s53r',
        repoId,
        affectedCallSites: [],
        unaffectedCallSites: [],
        coveragePercent: 100,
        analyzedAt: new Date().toISOString(),
      },
      status: 'validated',
    });
    seedApprovedPatch();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function wire422ThenLookup(candidates: CreatedPullRequest[]) {
    // Real client 422 path: force HTTP create + real findPullRequestsByBranch for recovery.
    (github.findPullRequestsByBranch as jest.Mock).mockRestore();
    github.forceHttpCreatePullRequest('acme', 'app', branchName);
    // Pre-create GET still empty (spy was restored — register mock empty complete via list).
    github.registerMockPullRequestLookupResult('acme', 'app', branchName, {
      status: 'complete',
      candidates: [],
      pagesFetched: 1,
    });

    transportFetch.mockImplementation(async (url: string, init?: { method?: string }) => {
      const method = (init?.method || 'GET').toUpperCase();
      if (method === 'POST' && /\/pulls$/.test(url)) {
        postCount += 1;
        // After first POST, subsequent lookups should see candidates.
        github.registerMockPullRequestLookupResult('acme', 'app', branchName, {
          status: 'complete',
          candidates,
          pagesFetched: 1,
        });
        return githubJson('A pull request already exists for acme:patchversion/lodash-2.0.0', {
          status: 422,
        });
      }
      throw new Error(`unexpected fetch ${method} ${url}`);
    });
  }

  test('422 with correct identity adopts exactly one candidate via orchestrator', async () => {
    const good = matchingPr();
    wire422ThenLookup([good]);

    const pr = await orchestrator.deliverPullRequest(tenantId, patchId, userId);
    expect(postCount).toBe(1);
    expect(pr.githubPrNumber).toBe(88);
    const op = db.getDeliveryOperation(tenantId, patchId)!;
    expect(op.status).toBe('local_persisted');
    expect(op.githubPrNumber).toBe(88);
    expect(op.expectedCommitSha).toBe(expectedSha);
    expect(op.githubRequestPhase).toBe('none');
  });

  test('422 with wrong marker cannot persist PR number/URL', async () => {
    wire422ThenLookup([
      matchingPr({
        body: embedPrIdentityMarker('stolen', 'ten_other', patchId),
      }),
    ]);

    await expect(orchestrator.deliverPullRequest(tenantId, patchId, userId)).rejects.toBeInstanceOf(
      PrIdentityMismatchError,
    );
    expect(postCount).toBe(1);
    const op = db.getDeliveryOperation(tenantId, patchId)!;
    expect(op.status).toBe('unresolved_manual_review');
    expect(op.githubPrNumber).toBeUndefined();
    expect(op.githubPrUrl).toBeUndefined();
    expect(op.githubRequestPhase).toBe('creating_pr');
    expect(shouldRetainQuotaAgainstDeliveryOperation(op)).toBe(true);
    expect(reservationFor(patchId)?.status).toBe('reserved');
    expect(await db.getPullRequestByFinding(tenantId, findingId)).toBeNull();
  });

  test('422 with wrong SHA cannot persist PR number/URL', async () => {
    wire422ThenLookup([matchingPr({ commitSha: 'wrong_remote_sha' })]);

    await expect(orchestrator.deliverPullRequest(tenantId, patchId, userId)).rejects.toBeInstanceOf(
      PrIdentityMismatchError,
    );
    const op = db.getDeliveryOperation(tenantId, patchId)!;
    expect(op.status).toBe('unresolved_manual_review');
    expect(op.githubPrNumber).toBeUndefined();
    expect(op.expectedCommitSha).toBe(expectedSha);
    expect(shouldRetainQuotaAgainstDeliveryOperation(op)).toBe(true);
  });

  test('422 with multiple candidates refuses adoption', async () => {
    wire422ThenLookup([matchingPr({ number: 1 }), matchingPr({ number: 2 })]);

    await expect(orchestrator.deliverPullRequest(tenantId, patchId, userId)).rejects.toBeInstanceOf(
      PrIdentityMismatchError,
    );
    const op = db.getDeliveryOperation(tenantId, patchId)!;
    expect(op.status).toBe('unresolved_manual_review');
    expect(op.githubPrNumber).toBeUndefined();
    expect(op.lastErrorCode).toMatch(/multiple_candidates/);
  });

  test('422 after creating_pr retains quota and never issues another POST on retry', async () => {
    wire422ThenLookup([
      matchingPr({
        body: 'legacy unmarked',
      }),
    ]);

    await expect(orchestrator.deliverPullRequest(tenantId, patchId, userId)).rejects.toBeInstanceOf(
      PrIdentityMismatchError,
    );
    expect(postCount).toBe(1);
    const op = db.getDeliveryOperation(tenantId, patchId)!;
    expect(op.status).toBe('unresolved_manual_review');
    expect(op.githubRequestPhase).toBe('creating_pr');
    expect(shouldRetainQuotaAgainstDeliveryOperation(op)).toBe(true);

    // Expire lease/claim and retry — must refuse (UMR), no second POST.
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

    await expect(orchestrator.deliverPullRequest(tenantId, patchId, userId)).rejects.toThrow(
      /manual review/i,
    );
    expect(postCount).toBe(1);
  });

  test.each([403, 404, 429, 500, 502])(
    'GitHub GET %s is not treated as empty complete lookup',
    async (status) => {
      (github.findPullRequestsByBranch as jest.Mock).mockRestore();
      transportFetch.mockResolvedValue(
        githubJson('error', { status }),
      );

      await expect(orchestrator.deliverPullRequest(tenantId, patchId, userId)).rejects.toBeInstanceOf(
        PrIdentityMismatchError,
      );
      expect(postCount).toBe(0);
      const op = db.getDeliveryOperation(tenantId, patchId)!;
      expect(op.status).toBe('unresolved_manual_review');
      expect(op.lastErrorCode).toMatch(/lookup_failed/);
      expect(op.githubPrNumber).toBeUndefined();
      expect(shouldRetainQuotaAgainstDeliveryOperation(op)).toBe(true);
    },
  );

  test('timeout/network lookup failure cannot authorize POST', async () => {
    (github.findPullRequestsByBranch as jest.Mock).mockRestore();
    transportFetch.mockRejectedValue(new Error('ETIMEDOUT socket hang up'));

    await expect(orchestrator.deliverPullRequest(tenantId, patchId, userId)).rejects.toBeInstanceOf(
      PrIdentityMismatchError,
    );
    expect(postCount).toBe(0);
    const op = db.getDeliveryOperation(tenantId, patchId)!;
    expect(op.status).toBe('unresolved_manual_review');
    expect(op.lastErrorCode).toMatch(/lookup_failed/);
  });

  test('incomplete lookup (pagination safety limit) fails closed without POST', async () => {
    (github.findPullRequestsByBranch as jest.Mock).mockResolvedValue({
      status: 'incomplete',
      reason: 'pagination_limit',
      candidates: [matchingPr()],
      pagesFetched: PULL_REQUEST_LOOKUP_MAX_PAGES,
      detail: `Pull request lookup exceeded safety limit of ${PULL_REQUEST_LOOKUP_MAX_PAGES} pages`,
    });

    await expect(orchestrator.deliverPullRequest(tenantId, patchId, userId)).rejects.toBeInstanceOf(
      PrIdentityMismatchError,
    );
    expect(postCount).toBe(0);
    const op = db.getDeliveryOperation(tenantId, patchId)!;
    expect(op.status).toBe('unresolved_manual_review');
    expect(op.lastErrorCode).toMatch(/lookup_incomplete/);
    expect(op.githubPrNumber).toBeUndefined();
  });

  test('pagination finds matching candidate on a later page', async () => {
    (github.findPullRequestsByBranch as jest.Mock).mockRestore();
    const page1 = Array.from({ length: 100 }, (_, i) => ({
      number: i + 1,
      url: `https://api.github.com/repos/acme/app/pulls/${i + 1}`,
      html_url: `https://github.com/acme/app/pull/${i + 1}`,
      head: { sha: `sha_other_${i}`, ref: branchName },
      base: { ref: 'main' },
      title: 'other',
      body: 'no marker',
      state: 'closed' as const,
    }));
    const good = {
      number: 999,
      url: 'https://api.github.com/repos/acme/app/pulls/999',
      html_url: 'https://github.com/acme/app/pull/999',
      head: { sha: expectedSha, ref: branchName },
      base: { ref: 'main' },
      title: 'good',
      body: embedPrIdentityMarker('ok', tenantId, patchId),
      state: 'open' as const,
      draft: true,
    };

    let page = 0;
    transportFetch.mockImplementation(async (url: string) => {
      page += 1;
      if (page === 1) {
        return githubJson(page1, {
          link: `<${url.replace('page=1', 'page=2')}>; rel="next"`,
        });
      }
      return githubJson([good]);
    });

    // Seed expected SHA then adopt via GET (not create).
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

    // Multiple candidates across pages → ambiguous (page1 closed + page2 open still >1).
    // Use only the matching open PR on page 2 by making page1 empty of same-branch opens...
    // selectAdoptablePr treats ALL candidates; closed ones still count toward length.
    // For "finds matching on later page" with unique candidate: page1 empty array + page2 good.
    page = 0;
    transportFetch.mockImplementation(async (url: string) => {
      page += 1;
      if (page === 1) {
        return githubJson([], {
          link: `<https://api.github.com/repos/acme/app/pulls?head=acme:${encodeURIComponent(branchName)}&state=all&per_page=100&page=2>; rel="next"`,
        });
      }
      return githubJson([good]);
    });

    const pr = await orchestrator.deliverPullRequest(tenantId, patchId, userId);
    expect(pr.githubPrNumber).toBe(999);
    expect(postCount).toBe(0);
    expect(db.getDeliveryOperation(tenantId, patchId)!.status).toBe('local_persisted');
  });

  test('multiple candidates across pages are ambiguous', async () => {
    (github.findPullRequestsByBranch as jest.Mock).mockResolvedValue({
      status: 'complete',
      candidates: [matchingPr({ number: 1 }), matchingPr({ number: 2 })],
      pagesFetched: 2,
    });

    // Need expected SHA for adopt attempt
    db.ensureDeliveryOperation({
      tenantId,
      patchId,
      branchName,
      githubInstallationId: 99,
    });
    db.claimDelivery(tenantId, patchId, 'w', 180);
    db.acquireDeliveryOperationLease({
      tenantId,
      patchId,
      workerId: 'w',
      leaseSeconds: 180,
    });
    db.transitionDeliveryOperation({
      tenantId,
      patchId,
      workerId: 'w',
      fromStatus: 'claimed',
      toStatus: 'remote_branch_ensured',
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

    await expect(orchestrator.deliverPullRequest(tenantId, patchId, userId)).rejects.toBeInstanceOf(
      PrIdentityMismatchError,
    );
    expect(db.getDeliveryOperation(tenantId, patchId)!.lastErrorCode).toMatch(/multiple_candidates/);
  });

  test('production path missing installation metadata fails closed', () => {
    const result = verifyCandidatePrIdentity({
      expectedTenantId: tenantId,
      expectedPatchId: patchId,
      expectedBranch: branchName,
      expectedBaseBranch: 'main',
      expectedCommitSha: expectedSha,
      expectedRepositoryFullName: 'acme/app',
      expectedGithubInstallationId: null,
      observedGithubInstallationId: 99,
      requireProductionMetadata: true,
      candidate: matchingPr(),
      candidateRepositoryFullName: 'acme/app',
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('missing_installation');
  });

  test('production path missing base branch fails closed', () => {
    const result = verifyCandidatePrIdentity({
      expectedTenantId: tenantId,
      expectedPatchId: patchId,
      expectedBranch: branchName,
      expectedBaseBranch: 'main',
      expectedCommitSha: expectedSha,
      expectedRepositoryFullName: 'acme/app',
      expectedGithubInstallationId: 99,
      observedGithubInstallationId: 99,
      requireProductionMetadata: true,
      candidate: matchingPr({ baseBranch: undefined }),
      candidateRepositoryFullName: 'acme/app',
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('missing_base_branch');
  });

  test('parseGitHubNextLink extracts rel=next', () => {
    expect(
      parseGitHubNextLink(
        '<https://api.github.com/repos/a/b/pulls?page=2>; rel="next", <https://api.github.com/repos/a/b/pulls?page=5>; rel="last"',
      ),
    ).toBe('https://api.github.com/repos/a/b/pulls?page=2');
    expect(parseGitHubNextLink(null)).toBeNull();
  });

  test('create embeds marker and createPullRequest receives identity context', async () => {
    let capturedIdentity: unknown;
    jest.spyOn(github, 'createPullRequest').mockImplementation(async (...args) => {
      postCount += 1;
      capturedIdentity = args[7];
      return {
        number: 42,
        url: 'https://api.github.com/repos/acme/app/pulls/42',
        htmlUrl: 'https://github.com/acme/app/pull/42',
        branch: branchName,
        baseBranch: 'main',
        commitSha: expectedSha,
        title: 't',
        body: args[3] as string,
        state: 'open' as const,
        isDraft: true,
      };
    });

    await orchestrator.deliverPullRequest(tenantId, patchId, userId);
    expect(postCount).toBe(1);
    expect(capturedIdentity).toMatchObject({
      expectedTenantId: tenantId,
      expectedPatchId: patchId,
      expectedCommitSha: expectedSha,
      expectedBranch: branchName,
    });
    const body = (github.createPullRequest as jest.Mock).mock.calls[0][3] as string;
    expect(body).toContain(generatePrIdentityMarker(tenantId, patchId));
  });

  test('B2.1: verified 422 adoption keeps attemptCount at 0 while mismatch and lookup failure increment exactly once', async () => {
    // 1. Verified 422 adoption completes delivery -> attemptCount stays 0, terminal lease cleared
    wire422ThenLookup([matchingPr()]);
    const pr = await orchestrator.deliverPullRequest(tenantId, patchId, userId);
    expect(pr.githubPrNumber).toBe(88);
    expect(postCount).toBe(1);
    const adoptedOp = db.getDeliveryOperation(tenantId, patchId)!;
    expect(adoptedOp.status).toBe('local_persisted');
    expect(adoptedOp.attemptCount).toBe(0);
    expect(adoptedOp.workerId).toBeUndefined();
    expect(adoptedOp.leaseExpiresAt).toBeUndefined();
  });

  test('B2.1: 422 identity mismatch increments attemptCount exactly once and clears terminal lease', async () => {
    wire422ThenLookup([
      matchingPr({
        body: embedPrIdentityMarker('stolen', 'ten_other', patchId),
      }),
    ]);

    await expect(orchestrator.deliverPullRequest(tenantId, patchId, userId)).rejects.toBeInstanceOf(
      PrIdentityMismatchError,
    );
    expect(postCount).toBe(1);
    const op = db.getDeliveryOperation(tenantId, patchId)!;
    expect(op.status).toBe('unresolved_manual_review');
    expect(op.attemptCount).toBe(1);
    expect(op.workerId).toBeUndefined();
    expect(op.leaseExpiresAt).toBeUndefined();

    // Retry refusal against terminal UMR must not increment attemptCount.
    await expect(orchestrator.deliverPullRequest(tenantId, patchId, userId)).rejects.toThrow(
      /manual review/i,
    );
    expect(db.getDeliveryOperation(tenantId, patchId)!.attemptCount).toBe(1);
  });

  test('B2.1: 422 lookup failure increments attemptCount exactly once', async () => {
    (github.findPullRequestsByBranch as jest.Mock).mockRestore();
    github.forceHttpCreatePullRequest('acme', 'app', branchName);
    github.registerMockPullRequestLookupResult('acme', 'app', branchName, {
      status: 'complete',
      candidates: [],
      pagesFetched: 1,
    });
    transportFetch.mockImplementation(async (url: string, init?: { method?: string }) => {
      const method = (init?.method || 'GET').toUpperCase();
      if (method === 'POST' && /\/pulls$/.test(url)) {
        postCount += 1;
        github.registerMockPullRequestLookupResult('acme', 'app', branchName, {
          status: 'failed',
          reason: 'http_error',
          statusCode: 502,
          detail: 'GitHub PR lookup failed with HTTP 502',
          candidates: [],
          pagesFetched: 1,
        });
        return githubJson('A pull request already exists for acme:patchversion/lodash-2.0.0', {
          status: 422,
        });
      }
      throw new Error(`unexpected fetch ${method} ${url}`);
    });

    await expect(orchestrator.deliverPullRequest(tenantId, patchId, userId)).rejects.toBeInstanceOf(
      PrIdentityMismatchError,
    );
    expect(postCount).toBe(1);
    const op = db.getDeliveryOperation(tenantId, patchId)!;
    expect(op.status).toBe('unresolved_manual_review');
    expect(op.attemptCount).toBe(1);
    expect(op.lastErrorCode).toMatch(/lookup_failed/);
  });

  test('B2.1: partial escalateIdentityFailure (step 1 succeeds, step 2 fails) stays attemptCount 1 and preserves mismatch diagnostics', async () => {
    wire422ThenLookup([
      matchingPr({
        commitSha: 'divergent_remote_sha',
      }),
    ]);

    const origTransition = db.transitionDeliveryOperation.bind(db);
    const spy = jest.spyOn(db, 'transitionDeliveryOperation').mockImplementation((input) => {
      if (input.toStatus === 'unresolved_manual_review') {
        throw new Error('simulated failure on second escalation transition');
      }
      return origTransition(input);
    });

    await expect(orchestrator.deliverPullRequest(tenantId, patchId, userId)).rejects.toThrow(
      /simulated failure on second escalation transition/,
    );
    spy.mockRestore();

    const op = db.getDeliveryOperation(tenantId, patchId)!;
    expect(op.attemptCount).toBe(1);
    expect(op.status).toBe('failed_needs_reconcile');
    expect(op.reconcileStatus).toBe('mismatched');
    expect(op.lastErrorCode).toBe('pr_identity_head_sha_mismatch');
    expect(op.githubRequestPhase).toBe('creating_pr');
  });
});
