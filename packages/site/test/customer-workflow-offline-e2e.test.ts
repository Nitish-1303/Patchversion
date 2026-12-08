/**
 * @jest-environment node
 *
 * Offline customer workflow E2E through real site HTTP handlers:
 * auth register → demo fixture scan → approvals → draft PR → idempotent re-POST.
 *
 * No live GitHub, OAuth, Neon, or isolation activation.
 * Quota: a newly registered tenant is on the developer plan (1 billable PR/month).
 * This suite performs a single successful delivery plus an idempotent replay
 * (no second billable PR); it does not assert a 402 quota response.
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
import { POST as authPost } from '../src/app/api/auth/route';
import { POST as scanPost } from '../src/app/api/scan/route';
import { POST as approvalsPost } from '../src/app/api/approvals/route';
import { POST as pullRequestsPost } from '../src/app/api/pull-requests/route';
import {
  DEMO_REPO_ID,
  getDatabase,
  setGitHubClient,
  _resetInstancesForTest,
} from '../src/app/api/backend';
import { RateLimiter } from '../src/app/api/security/rate-limiter';

class CountingTransport implements GitHubTransport {
  calls = 0;
  async fetch(_url: string, _init?: RequestInit): Promise<Response> {
    this.calls += 1;
    throw new Error(`Unexpected GitHub call #${this.calls}: ${_url}`);
  }
}

describe('Customer workflow offline E2E (site HTTP handlers)', () => {
  jest.setTimeout(120_000);

  let tmpDir: string;
  let sessionToken: string;
  let tenantId: string;
  let countingTransport: CountingTransport;
  let mockTransport: OfflineMockTransport;
  let configuredGithub: GitHubClient;

  const demoGithubInstallationId = 10001;

  const { privateKey: testPrivateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  function createAuthedReq(
    urlPath: string,
    method: string,
    token: string | undefined,
    body?: object,
  ): NextRequest {
    return new NextRequest(new URL(urlPath, 'http://localhost:3000'), {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  }

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-customer-e2e-offline-'));
    process.env.PATCHVERSION_STATE_DIR = tmpDir;
    process.env.PATCHVERSION_SESSION_SECRET =
      'test-secret-at-least-32-chars-long-customer-e2e-offline';

    countingTransport = new CountingTransport();
    mockTransport = new OfflineMockTransport();
    mockTransport.post(`/app/installations/${demoGithubInstallationId}/access_tokens`, async () => {
      return new Response(
        JSON.stringify({
          token: 'ghs_test_token_customer_e2e',
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      );
    });
    mockTransport.get('/repos/patchbay-demo/checkout-service/commits/main', async () => {
      return new Response(JSON.stringify({ sha: 'base_sha_demo_main_001' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    configuredGithub = new GitHubClient(
      {
        appId: '424242',
        privateKey: testPrivateKey,
        webhookSecret: 'customer-e2e-webhook-secret',
      },
      mockTransport,
    );

    _resetInstancesForTest();
    RateLimiter.resetForTest();
    setGitHubClient(configuredGithub);
  });

  afterAll(() => {
    RateLimiter.resetForTest();
    _resetInstancesForTest();
    setGitHubClient(null);
    delete process.env.PATCHVERSION_STATE_DIR;
    delete process.env.PATCHVERSION_SESSION_SECRET;
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5 });
    } catch {
      // Windows lock tolerance
    }
  });

  beforeEach(() => {
    countingTransport.calls = 0;
    RateLimiter.resetForTest();
    setGitHubClient(configuredGithub);
  });

  test('unauthorized pull-requests POST makes zero GitHub transport calls', async () => {
    setGitHubClient(
      new GitHubClient(
        {
          appId: '424242',
          privateKey: testPrivateKey,
          webhookSecret: 'x',
        },
        countingTransport,
      ),
    );

    const res = await pullRequestsPost(
      createAuthedReq('/api/pull-requests', 'POST', undefined, { patchId: 'patch_anything' }),
    );
    expect(res.status).toBe(401);
    expect(countingTransport.calls).toBe(0);
  });

  test('auth → scan → approve → draft PR → idempotent re-POST (offline)', async () => {
    // 1) Register tenant through POST /api/auth
    const registerRes = await authPost(
      createAuthedReq('/api/auth', 'POST', undefined, {
        action: 'register',
        email: 'customer.e2e@example.com',
        password: 'securePassword123!',
        tenantName: 'Customer E2E Workspace',
      }),
    );
    expect(registerRes.status).toBe(200);
    const registerBody = await registerRes.json();
    expect(registerBody.authenticated).toBe(true);
    expect(registerBody.token).toBeDefined();
    expect(registerBody.tenant?.id).toBeDefined();
    sessionToken = registerBody.token;
    tenantId = registerBody.tenant.id;

    // Developer plan allows 1 billable PR/month; one delivery + idempotent replay stays within quota.
    // Do not invent a 402 assertion here.

    // 2–3) Attach trusted demo fixture via scan bootstrap convention (DEMO_REPO_ID)
    //     and inject configured mock GitHub client (already set in beforeAll/beforeEach).
    expect(configuredGithub.isConfigured()).toBe(true);

    // 4) POST /api/scan
    const scanRes = await scanPost(
      createAuthedReq('/api/scan', 'POST', sessionToken, {
        repositoryId: DEMO_REPO_ID,
      }),
    );
    expect(scanRes.status).toBe(200);
    const scanBody = await scanRes.json();
    expect(scanBody.success).toBe(true);
    expect(scanBody.repositoryId).toBe(DEMO_REPO_ID);
    expect(scanBody.findingsCount).toBeGreaterThan(0);
    expect(Array.isArray(scanBody.results)).toBe(true);
    expect(scanBody.results.length).toBeGreaterThan(0);

    const firstResult = scanBody.results[0];
    expect(firstResult.error).toBeUndefined();
    expect(firstResult.patch).toBeDefined();
    expect(firstResult.validation).toBeDefined();
    expect(firstResult.validation.status).toBe('passed');
    expect(firstResult.validation.proof).toBeTruthy();
    expect(firstResult.finding?.packageName).toBeDefined();
    expect(firstResult.finding?.toVersion).toBeDefined();

    const patchId = firstResult.patch.id as string;
    const diffHash = firstResult.patch.diffHash as string;
    expect(patchId).toBeTruthy();
    expect(diffHash).toBeTruthy();

    // 5) Persist evidence: patch + validation in store for this tenant
    const db = getDatabase();
    const persistedPatch = await db.getPatch(tenantId, patchId);
    expect(persistedPatch).not.toBeNull();
    expect(persistedPatch?.diffHash).toBe(diffHash);
    const persistedValidation = await db.getValidationByPatch(tenantId, patchId);
    expect(persistedValidation?.status).toBe('passed');
    expect(persistedValidation?.proof).toBeTruthy();

    const repo = await db.getRepository(tenantId, DEMO_REPO_ID);
    expect(repo).not.toBeNull();
    expect(repo?.isDemo).toBe(true);
    expect(repo?.fullName).toBe('patchbay-demo/checkout-service');

    // 6–7) POST /api/approvals with scan-returned patchId + diffHash
    const approvalRes = await approvalsPost(
      createAuthedReq('/api/approvals', 'POST', sessionToken, {
        patchId,
        diffHash,
      }),
    );
    expect(approvalRes.status).toBe(200);
    const approvalBody = await approvalRes.json();
    expect(approvalBody.success).toBe(true);
    expect(approvalBody.approval?.status).toBe('active');
    expect(approvalBody.approval?.diffHashAtApproval).toBe(diffHash);

    const activeApproval = await db.getActiveApproval(tenantId, patchId);
    expect(activeApproval).not.toBeNull();

    // Mock draft PR adoption path for offline delivery
    const packageName = firstResult.finding.packageName as string;
    const toVersion = firstResult.finding.toVersion as string;
    const branchName = `patchversion/${packageName}-${toVersion}`;
    configuredGithub.registerMockPullRequest('patchbay-demo', 'checkout-service', branchName, {
      number: 4242,
      url: 'https://api.github.com/repos/patchbay-demo/checkout-service/pulls/4242',
      htmlUrl: 'https://github.com/patchbay-demo/checkout-service/pull/4242',
      branch: branchName,
      baseBranch: 'main',
      commitSha: 'patch_commit_sha_customer_e2e',
      title: `fix(${packageName}): upgrade to ${toVersion}`,
      body: 'Offline E2E verified automated fix',
      state: 'open',
      isDraft: true,
    });
    setGitHubClient(configuredGithub);

    // 8) POST /api/pull-requests
    const prRes = await pullRequestsPost(
      createAuthedReq('/api/pull-requests', 'POST', sessionToken, { patchId }),
    );
    expect(prRes.status).toBe(200);
    const prBody = await prRes.json();
    expect(prBody.success).toBe(true);
    expect(prBody.pullRequest).toBeDefined();
    expect(prBody.pullRequest.patchId).toBe(patchId);
    expect(prBody.pullRequest.githubPrNumber).toBe(4242);
    expect(prBody.pullRequest.githubPrUrl).toBe(
      'https://github.com/patchbay-demo/checkout-service/pull/4242',
    );
    expect(prBody.pullRequest.status).toBe('open');
    expect(prBody.pullRequest.isDraft).toBe(true);
    expect(prBody.pullRequest.branchName).toBe(branchName);
    expect(prBody.pullRequest.commitSha).toBe('patch_commit_sha_customer_e2e');

    // 9) Persisted PR metadata
    const findingId = firstResult.finding.id as string;
    const persistedPr = await db.getPullRequestByFinding(tenantId, findingId);
    expect(persistedPr).not.toBeNull();
    expect(persistedPr?.id).toBe(prBody.pullRequest.id);
    expect(persistedPr?.githubPrNumber).toBe(4242);
    expect(persistedPr?.patchId).toBe(patchId);

    // 10) Identical POST → idempotent, zero additional GitHub calls
    setGitHubClient(
      new GitHubClient(
        {
          appId: '424242',
          privateKey: testPrivateKey,
          webhookSecret: 'x',
        },
        countingTransport,
      ),
    );

    const replayRes = await pullRequestsPost(
      createAuthedReq('/api/pull-requests', 'POST', sessionToken, { patchId }),
    );
    expect(replayRes.status).toBe(200);
    const replayBody = await replayRes.json();
    expect(replayBody.idempotent).toBe(true);
    expect(replayBody.pullRequest.id).toBe(prBody.pullRequest.id);
    expect(replayBody.pullRequest.githubPrNumber).toBe(4242);
    expect(countingTransport.calls).toBe(0);

    const allPrs = await db.listPullRequests(tenantId, DEMO_REPO_ID);
    const forFinding = allPrs.filter((pr) => pr.findingId === findingId);
    expect(forFinding).toHaveLength(1);
  });
});
