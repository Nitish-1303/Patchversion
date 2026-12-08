/**
 * @jest-environment node
 */
import { NextRequest } from 'next/server';
import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import {
  GitHubClient,
  OfflineMockTransport,
  type GitHubTransport,
} from '@patchversion/engine';

type MockCreatedPullRequest = {
  number: number;
  url: string;
  htmlUrl: string;
  branch: string;
  baseBranch?: string;
  commitSha: string;
  title: string;
  body: string;
  state: 'open' | 'closed';
  isDraft?: boolean;
};

const SAMPLE_DIFF = [
  '--- a/index.js',
  '+++ b/index.js',
  '@@ -1 +1 @@',
  '-old',
  '+new',
  '',
].join('\n');
import { POST as pullRequestsPost } from '../src/app/api/pull-requests/route';
import {
  getDatabase,
  getGitHubClient,
  setGitHubClient,
  _resetInstancesForTest,
} from '../src/app/api/backend';

class CountingTransport implements GitHubTransport {
  calls = 0;
  async fetch(_url: string, _init?: RequestInit): Promise<Response> {
    this.calls += 1;
    throw new Error(`Unexpected GitHub call #${this.calls}: ${_url}`);
  }
}

describe('POST /api/pull-requests — draft PR API', () => {
  let tmpDir: string;
  const tenantId = 'ten_draft_pr_alpha';
  const tenantIdB = 'ten_draft_pr_bravo';
  const githubInstallationId = 77001;

  let ownerToken: string;
  let ownerUserId: string;
  let ownerTokenB: string;
  let countingTransport: CountingTransport;
  let mockTransport: OfflineMockTransport;
  let configuredGithub: GitHubClient;

  const { privateKey: testPrivateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  function createAuthedReq(token: string | undefined, body: object): NextRequest {
    return new NextRequest(new URL('/api/pull-requests', 'http://localhost:3000'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    });
  }

  async function seedVerifiedPatch(options: {
    tenantId: string;
    userId: string;
    repoOverrides?: Record<string, unknown>;
    packageName?: string;
    toVersion?: string;
    withApproval?: boolean;
    withValidation?: boolean;
    validationStatus?: 'passed' | 'failed' | 'inconclusive';
    withProof?: boolean;
    installationStatus?: 'active' | 'suspended';
    skipInstallation?: boolean;
  }) {
    const db = getDatabase();
    const packageName = options.packageName ?? 'mockpay';
    const toVersion = options.toVersion ?? '2.0.0';
    const owner = 'acme-org';
    const name = `${packageName}-service`;
    // Stable per-package GitHub repo id so repeated seeds do not collide on fullName.
    const githubRepoId =
      880000 +
      Array.from(packageName).reduce((sum, ch) => sum + ch.charCodeAt(0), 0);

    let installationId: string | undefined;
    if (!options.skipInstallation) {
      const inst = await db.saveInstallation(options.tenantId, githubInstallationId, owner);
      if (options.installationStatus && options.installationStatus !== 'active') {
        await db.updateInstallationStatus(options.tenantId, githubInstallationId, options.installationStatus);
      }
      installationId = inst.id;
    }

    const repo = await db.saveRepository(options.tenantId, installationId ?? 'inst_missing', {
      githubRepoId,
      fullName: `${owner}/${name}`,
      owner,
      name,
      defaultBranch: 'main',
      isPrivate: false,
      isDemo: false,
      ...(options.repoOverrides ?? {}),
    });

    const change = {
      id: `change_${packageName}_${toVersion}`,
      packageName,
      ecosystem: 'npm' as const,
      fromVersion: '1.0.0',
      toVersion,
      detectedAt: new Date().toISOString(),
      source: 'registry' as const,
      sourceUrl: `https://example.com/${packageName}`,
      rawNotes: 'Breaking API change',
      classification: {
        isBreaking: true,
        confidence: 1.0,
        affectedExports: ['charges.create'],
        reason: 'Breaking API change',
      },
      severity: 'breaking' as const,
    };

    const finding = await db.saveFinding(options.tenantId, repo.id, {
      packageName,
      fromVersion: '1.0.0',
      toVersion,
      isBreaking: true,
      changeRecord: change,
      impactAnalysis: {
        changeId: change.id,
        repoId: repo.id,
        affectedCallSites: [],
        unaffectedCallSites: [],
        coveragePercent: 100,
        analyzedAt: new Date().toISOString(),
      },
      status: 'validated',
    });

    const patch = await db.savePatch(options.tenantId, finding.id, SAMPLE_DIFF);

    if (options.withValidation !== false) {
      const status = options.validationStatus ?? 'passed';
      const includeProof = options.withProof !== false && status === 'passed';
      await db.saveValidation(options.tenantId, patch.id, {
        status,
        executionLogs: 'validation',
        durationMs: 42,
        ...(includeProof
          ? {
              proof: {
                id: `proof_${patch.id}`,
                changeId: change.id,
                repoId: repo.id,
                baselineResult: { passed: 1, failed: 0, total: 1, output: 'PASS', exitCode: 0 },
                redResult: { passed: 0, failed: 1, total: 1, output: 'FAIL', exitCode: 1 },
                greenResult: { passed: 1, failed: 0, total: 1, output: 'PASS', exitCode: 0 },
                fixDiff: SAMPLE_DIFF,
                fixedFiles: ['index.js'],
                coverageVerified: 1,
                coverageTotal: 1,
                unverifiable: [],
                producedAt: new Date().toISOString(),
                sandboxType: 'local-process',
                durationMs: 42,
              },
            }
          : {}),
      });
    }

    if (options.withApproval !== false) {
      await db.approvePatch(options.tenantId, patch.id, options.userId, patch.diffHash);
    }

    return { repo, finding, patch, branchName: `patchversion/${packageName}-${toVersion}` };
  }

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-draft-pr-api-'));
    process.env.PATCHVERSION_STATE_DIR = tmpDir;
    process.env.PATCHVERSION_SESSION_SECRET = 'test-secret-at-least-32-chars-long-draft-pr-api';

    countingTransport = new CountingTransport();
    mockTransport = new OfflineMockTransport();
    mockTransport.post(`/app/installations/${githubInstallationId}/access_tokens`, async () => {
      return new Response(
        JSON.stringify({
          token: 'ghs_test_token_draft_pr',
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      );
    });
    configuredGithub = new GitHubClient(
      {
        appId: '424242',
        privateKey: testPrivateKey,
        webhookSecret: 'draft-pr-webhook-secret',
      },
      mockTransport,
    );

    _resetInstancesForTest();
    setGitHubClient(configuredGithub);

    const db = getDatabase();
    await db.createTenant('Draft PR Alpha', tenantId);
    // Avoid developer plan's 1 PR/month quota colliding across success + idempotency cases.
    await db.updateTenantPlan(tenantId, 'repository');
    const owner = await db.createUser(tenantId, 'owner.draft@example.com', 'owner');
    ownerUserId = owner.id;
    ownerToken = (await db.createSession(owner.id)).token;

    await db.createTenant('Draft PR Bravo', tenantIdB);
    const ownerB = await db.createUser(tenantIdB, 'owner.bravo@example.com', 'owner');
    ownerTokenB = (await db.createSession(ownerB.id)).token;
  });

  afterAll(() => {
    _resetInstancesForTest();
    setGitHubClient(null);
    delete process.env.PATCHVERSION_STATE_DIR;
    delete process.env.PATCHVERSION_SESSION_SECRET;
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  beforeEach(() => {
    countingTransport.calls = 0;
    setGitHubClient(configuredGithub);
  });

  test('rejects unauthenticated requests with 401 and zero GitHub calls', async () => {
    setGitHubClient(new GitHubClient({
      appId: '424242',
      privateKey: testPrivateKey,
      webhookSecret: 'x',
    }, countingTransport));

    const res = await pullRequestsPost(createAuthedReq(undefined, { patchId: 'anything' }));
    expect(res.status).toBe(401);
    expect(countingTransport.calls).toBe(0);
  });

  test('rejects cross-tenant patch access with 404 and zero GitHub calls', async () => {
    const seeded = await seedVerifiedPatch({ tenantId, userId: ownerUserId, packageName: 'xtenant' });
    setGitHubClient(new GitHubClient({
      appId: '424242',
      privateKey: testPrivateKey,
      webhookSecret: 'x',
    }, countingTransport));

    const res = await pullRequestsPost(createAuthedReq(ownerTokenB, { patchId: seeded.patch.id }));
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.code).toBe('PATCH_NOT_FOUND');
    expect(countingTransport.calls).toBe(0);
  });

  test('rejects revoked repository with 403 and zero GitHub calls', async () => {
    // Dedicated installation so deletion does not revoke fixtures from other cases.
    const revokedInstallId = 77099;
    const db = getDatabase();
    const inst = await db.saveInstallation(tenantId, revokedInstallId, 'acme-org');
    const revokedRepo = await db.saveRepository(tenantId, inst.id, {
      githubRepoId: 88099,
      fullName: 'acme-org/orphan-repo',
      owner: 'acme-org',
      name: 'orphan-repo',
      defaultBranch: 'main',
      isPrivate: false,
      isDemo: false,
    });
    const change = {
      id: 'change_orphan',
      packageName: 'orphanpkg',
      ecosystem: 'npm' as const,
      fromVersion: '1.0.0',
      toVersion: '2.0.0',
      detectedAt: new Date().toISOString(),
      source: 'registry' as const,
      sourceUrl: 'https://example.com/orphanpkg',
      rawNotes: 'x',
      classification: {
        isBreaking: true,
        confidence: 1,
        affectedExports: [],
        reason: 'x',
      },
      severity: 'breaking' as const,
    };
    const finding = await db.saveFinding(tenantId, revokedRepo.id, {
      packageName: 'orphanpkg',
      fromVersion: '1.0.0',
      toVersion: '2.0.0',
      isBreaking: true,
      changeRecord: change,
      impactAnalysis: {
        changeId: change.id,
        repoId: revokedRepo.id,
        affectedCallSites: [],
        unaffectedCallSites: [],
        coveragePercent: 100,
        analyzedAt: new Date().toISOString(),
      },
      status: 'validated',
    });
    const patch = await db.savePatch(tenantId, finding.id, SAMPLE_DIFF);
    await db.saveValidation(tenantId, patch.id, {
      status: 'passed',
      executionLogs: 'ok',
      durationMs: 1,
      proof: {
        id: 'proof_orphan',
        changeId: change.id,
        repoId: revokedRepo.id,
        baselineResult: { passed: 1, failed: 0, total: 1, output: 'PASS', exitCode: 0 },
        redResult: { passed: 0, failed: 1, total: 1, output: 'FAIL', exitCode: 1 },
        greenResult: { passed: 1, failed: 0, total: 1, output: 'PASS', exitCode: 0 },
        fixDiff: SAMPLE_DIFF,
        fixedFiles: ['index.js'],
        coverageVerified: 1,
        coverageTotal: 1,
        unverifiable: [],
        producedAt: new Date().toISOString(),
        sandboxType: 'local-process',
        durationMs: 1,
      },
    });
    await db.approvePatch(tenantId, patch.id, ownerUserId, patch.diffHash);
    await db.updateInstallationStatus(tenantId, revokedInstallId, 'deleted');

    setGitHubClient(new GitHubClient({
      appId: '424242',
      privateKey: testPrivateKey,
      webhookSecret: 'x',
    }, countingTransport));

    const res = await pullRequestsPost(createAuthedReq(ownerToken, { patchId: patch.id }));
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.code).toBe('REPOSITORY_REVOKED');
    expect(countingTransport.calls).toBe(0);
  });

  test('rejects inactive installation with 403 and zero GitHub calls', async () => {
    const seeded = await seedVerifiedPatch({
      tenantId,
      userId: ownerUserId,
      packageName: 'inactiveinst',
      installationStatus: 'suspended',
    });

    setGitHubClient(new GitHubClient({
      appId: '424242',
      privateKey: testPrivateKey,
      webhookSecret: 'x',
    }, countingTransport));

    const res = await pullRequestsPost(createAuthedReq(ownerToken, { patchId: seeded.patch.id }));
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.code).toBe('INSTALLATION_INACTIVE');
    expect(countingTransport.calls).toBe(0);
  });

  test('rejects unverified patches with 400 and zero GitHub calls', async () => {
    const seeded = await seedVerifiedPatch({
      tenantId,
      userId: ownerUserId,
      packageName: 'unverified',
      withProof: false,
      validationStatus: 'failed',
      withApproval: false,
    });

    setGitHubClient(new GitHubClient({
      appId: '424242',
      privateKey: testPrivateKey,
      webhookSecret: 'x',
    }, countingTransport));

    const res = await pullRequestsPost(createAuthedReq(ownerToken, { patchId: seeded.patch.id }));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe('PATCH_NOT_VERIFIED');
    expect(countingTransport.calls).toBe(0);
  });

  test('rejects patches without approval with 400 and zero GitHub calls', async () => {
    const seeded = await seedVerifiedPatch({
      tenantId,
      userId: ownerUserId,
      packageName: 'noapproval',
      withApproval: false,
    });

    setGitHubClient(new GitHubClient({
      appId: '424242',
      privateKey: testPrivateKey,
      webhookSecret: 'x',
    }, countingTransport));

    const res = await pullRequestsPost(createAuthedReq(ownerToken, { patchId: seeded.patch.id }));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe('APPROVAL_REQUIRED');
    expect(countingTransport.calls).toBe(0);
  });

  test('returns 503 when GitHub App is not configured for non-demo repos', async () => {
    const seeded = await seedVerifiedPatch({
      tenantId,
      userId: ownerUserId,
      packageName: 'noconfig',
    });

    // Unconfigured client (null config) — isConfigured() === false
    setGitHubClient(new GitHubClient(null, countingTransport));
    expect(getGitHubClient().isConfigured()).toBe(false);

    const res = await pullRequestsPost(createAuthedReq(ownerToken, { patchId: seeded.patch.id }));
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.code).toBe('GITHUB_NOT_CONFIGURED');
    expect(countingTransport.calls).toBe(0);
  });

  test('mocked success persists PR number, URL, and status', async () => {
    const seeded = await seedVerifiedPatch({
      tenantId,
      userId: ownerUserId,
      packageName: 'successpkg',
      toVersion: '3.0.0',
    });

    mockTransport.get(`/repos/${seeded.repo.fullName}/commits/main`, async () => {
      return new Response(JSON.stringify({ sha: 'base_sha_main_001' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const mockPr: MockCreatedPullRequest = {
      number: 777,
      url: `https://api.github.com/repos/${seeded.repo.fullName}/pulls/777`,
      htmlUrl: `https://github.com/${seeded.repo.fullName}/pull/777`,
      branch: seeded.branchName,
      baseBranch: 'main',
      commitSha: 'patch_commit_sha_777',
      title: 'fix(successpkg): upgrade to 3.0.0',
      body: 'Verified automated fix',
      state: 'open',
      isDraft: true,
    };
    configuredGithub.registerMockPullRequest(
      seeded.repo.owner,
      seeded.repo.name,
      seeded.branchName,
      mockPr,
    );
    setGitHubClient(configuredGithub);

    const res = await pullRequestsPost(createAuthedReq(ownerToken, { patchId: seeded.patch.id }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.pullRequest.githubPrNumber).toBe(777);
    expect(body.pullRequest.githubPrUrl).toBe(
      `https://github.com/${seeded.repo.fullName}/pull/777`,
    );
    expect(body.pullRequest.status).toBe('open');
    expect(body.pullRequest.isDraft).toBe(true);
    expect(body.pullRequest.branchName).toBe(seeded.branchName);
    expect(body.pullRequest.commitSha).toBe('patch_commit_sha_777');

    const db = getDatabase();
    const persisted = await db.getPullRequestByFinding(tenantId, seeded.finding.id);
    expect(persisted).not.toBeNull();
    expect(persisted?.githubPrNumber).toBe(777);
    expect(persisted?.githubPrUrl).toContain('/pull/777');
  });

  test('idempotent re-delivery returns existing PR without creating a duplicate', async () => {
    const seeded = await seedVerifiedPatch({
      tenantId,
      userId: ownerUserId,
      packageName: 'idempotent',
      toVersion: '4.0.0',
    });

    mockTransport.get(`/repos/${seeded.repo.fullName}/commits/main`, async () => {
      return new Response(JSON.stringify({ sha: 'base_sha_main_001' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const mockPr: MockCreatedPullRequest = {
      number: 888,
      url: `https://api.github.com/repos/${seeded.repo.fullName}/pulls/888`,
      htmlUrl: `https://github.com/${seeded.repo.fullName}/pull/888`,
      branch: seeded.branchName,
      baseBranch: 'main',
      commitSha: 'patch_commit_sha_888',
      title: 'fix(idempotent): upgrade to 4.0.0',
      body: 'Verified',
      state: 'open',
      isDraft: true,
    };
    configuredGithub.registerMockPullRequest(
      seeded.repo.owner,
      seeded.repo.name,
      seeded.branchName,
      mockPr,
    );
    setGitHubClient(configuredGithub);

    const first = await pullRequestsPost(createAuthedReq(ownerToken, { patchId: seeded.patch.id }));
    expect(first.status).toBe(200);
    const firstBody = await first.json();
    expect(firstBody.pullRequest.githubPrNumber).toBe(888);

    // Second call must short-circuit on persisted state (no duplicate PR).
    setGitHubClient(new GitHubClient({
      appId: '424242',
      privateKey: testPrivateKey,
      webhookSecret: 'x',
    }, countingTransport));

    const second = await pullRequestsPost(createAuthedReq(ownerToken, { patchId: seeded.patch.id }));
    expect(second.status).toBe(200);
    const secondBody = await second.json();
    expect(secondBody.idempotent).toBe(true);
    expect(secondBody.pullRequest.id).toBe(firstBody.pullRequest.id);
    expect(secondBody.pullRequest.githubPrNumber).toBe(888);
    expect(countingTransport.calls).toBe(0);

    const db = getDatabase();
    const all = await db.listPullRequests(tenantId, seeded.repo.id);
    const forFinding = all.filter((pr) => pr.findingId === seeded.finding.id);
    expect(forFinding).toHaveLength(1);
  });

  test('rejects a different patch for a finding that already has a PR (409, zero GitHub)', async () => {
    const seeded = await seedVerifiedPatch({
      tenantId,
      userId: ownerUserId,
      packageName: 'multipatch',
      toVersion: '5.0.0',
    });

    mockTransport.get(`/repos/${seeded.repo.fullName}/commits/main`, async () => {
      return new Response(JSON.stringify({ sha: 'base_sha_main_001' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const mockPr: MockCreatedPullRequest = {
      number: 901,
      url: `https://api.github.com/repos/${seeded.repo.fullName}/pulls/901`,
      htmlUrl: `https://github.com/${seeded.repo.fullName}/pull/901`,
      branch: seeded.branchName,
      baseBranch: 'main',
      commitSha: 'patch_commit_sha_901',
      title: 'fix(multipatch): upgrade to 5.0.0',
      body: 'Verified',
      state: 'open',
      isDraft: true,
    };
    configuredGithub.registerMockPullRequest(
      seeded.repo.owner,
      seeded.repo.name,
      seeded.branchName,
      mockPr,
    );
    setGitHubClient(configuredGithub);

    const first = await pullRequestsPost(createAuthedReq(ownerToken, { patchId: seeded.patch.id }));
    expect(first.status).toBe(200);
    const firstBody = await first.json();
    expect(firstBody.pullRequest.patchId).toBe(seeded.patch.id);

    // Second patch for the same finding (explicit id — Postgres-style multi-patch).
    const db = getDatabase();
    const secondDiff = [
      '--- a/index.js',
      '+++ b/index.js',
      '@@ -1 +1 @@',
      '-old',
      '+newer',
      '',
    ].join('\n');
    const secondPatchId = `patch_multipatch_second_${Date.now()}`;
    const secondPatch = await db.savePatch(
      tenantId,
      seeded.finding.id,
      secondDiff,
      undefined,
      secondPatchId,
    );
    expect(secondPatch.id).not.toBe(seeded.patch.id);
    expect(secondPatch.findingId).toBe(seeded.finding.id);

    await db.saveValidation(tenantId, secondPatch.id, {
      status: 'passed',
      executionLogs: 'validation',
      durationMs: 10,
      proof: {
        id: `proof_${secondPatch.id}`,
        changeId: seeded.finding.changeRecord.id,
        repoId: seeded.repo.id,
        baselineResult: { passed: 1, failed: 0, total: 1, output: 'PASS', exitCode: 0 },
        redResult: { passed: 0, failed: 1, total: 1, output: 'FAIL', exitCode: 1 },
        greenResult: { passed: 1, failed: 0, total: 1, output: 'PASS', exitCode: 0 },
        fixDiff: secondDiff,
        fixedFiles: ['index.js'],
        coverageVerified: 1,
        coverageTotal: 1,
        unverifiable: [],
        producedAt: new Date().toISOString(),
        sandboxType: 'local-process',
        durationMs: 10,
      },
    });
    await db.approvePatch(tenantId, secondPatch.id, ownerUserId, secondPatch.diffHash);

    setGitHubClient(new GitHubClient({
      appId: '424242',
      privateKey: testPrivateKey,
      webhookSecret: 'x',
    }, countingTransport));

    const second = await pullRequestsPost(createAuthedReq(ownerToken, { patchId: secondPatch.id }));
    expect(second.status).toBe(409);
    const secondBody = await second.json();
    expect(secondBody.code).toBe('PATCH_PR_CONFLICT');
    expect(secondBody.existingPatchId).toBe(seeded.patch.id);
    expect(secondBody.existingPullRequestId).toBe(firstBody.pullRequest.id);
    expect(countingTransport.calls).toBe(0);
  });

  test('rejects when patch diff drifts after approval with zero GitHub calls', async () => {
    const seeded = await seedVerifiedPatch({
      tenantId,
      userId: ownerUserId,
      packageName: 'staleapproval',
    });

    // Drift the patch content after approval (same patch id via finding upsert).
    const db = getDatabase();
    const driftedDiff = [
      '--- a/index.js',
      '+++ b/index.js',
      '@@ -1 +1 @@',
      '-old',
      '+drifted',
      '',
    ].join('\n');
    const drifted = await db.savePatch(tenantId, seeded.finding.id, driftedDiff);
    expect(drifted.id).toBe(seeded.patch.id);
    expect(drifted.diffHash).not.toBe(seeded.patch.diffHash);

    setGitHubClient(new GitHubClient({
      appId: '424242',
      privateKey: testPrivateKey,
      webhookSecret: 'x',
    }, countingTransport));

    const res = await pullRequestsPost(createAuthedReq(ownerToken, { patchId: drifted.id }));
    expect(res.status).toBe(400);
    const body = await res.json();
    // getActiveApproval invalidates drifted approvals and returns null → APPROVAL_REQUIRED;
    // APPROVAL_STALE remains defense-in-depth if a store returns active+mismatched hash.
    expect(['APPROVAL_REQUIRED', 'APPROVAL_STALE']).toContain(body.code);
    expect(countingTransport.calls).toBe(0);
  });
});
