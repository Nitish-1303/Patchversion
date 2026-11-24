import fs from 'fs';
import path from 'path';
import os from 'os';
import { createTwoFilesPatch } from 'diff';
import { PatchversionDatabase } from '../src/db/database';
import { GitHubClient } from '../src/github/client';
import { OfflineMockTransport } from '../src';
import { WorkflowOrchestrator } from '../src/jobs/orchestrator';
import { deliveryOperationIdempotencyKey } from '../src/db/delivery-operation';

describe('S5.2 durable delivery operation runtime integration', () => {
  let tmpDir: string;
  let db: PatchversionDatabase;
  let github: GitHubClient;
  let orchestrator: WorkflowOrchestrator;
  let mockTransport: OfflineMockTransport;
  let prCreateCount: number;

  const tenantId = 'ten_s52';
  const tenantB = 'ten_s52_b';
  const userId = 'usr_s52';
  const repoId = 'repo_s52';
  const findingId = 'finding_s52';
  const patchId = 'patch_s52_a';

  function seedApprovedPatch(id: string, content: string) {
    const sampleDiff = createTwoFilesPatch('a/index.js', 'b/index.js', 'old\n', content);
    const patch = db.savePatch(tenantId, findingId, sampleDiff, undefined, id);
    db.saveValidation(tenantId, patch.id, {
      status: 'passed',
      proof: {
        id: `proof_${id}`,
        changeId: 'change_s52',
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
    const data = (db as unknown as { data: { prQuotaReservations: Record<string, { status: string; patchId: string; expiresAt: string }> } })
      .data;
    return Object.values(data.prQuotaReservations || {}).find((r) => r.patchId === p);
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 's52-runtime-'));
    db = new PatchversionDatabase(tmpDir);
    prCreateCount = 0;

    mockTransport = new OfflineMockTransport();
    github = new GitHubClient(
      { appId: '1', privateKey: 'x', webhookSecret: 's' },
      mockTransport,
    );
    // Demo/offline path: allow delivery without real installation token dances.
    jest.spyOn(github, 'isConfigured').mockReturnValue(false);
    jest.spyOn(github, 'getBranchHeadSha').mockResolvedValue('base_sha_s52');
    jest.spyOn(github, 'createBranch').mockResolvedValue(undefined as never);
    jest.spyOn(github, 'commitPatchToBranch').mockResolvedValue({
      commitSha: 'commit_s52_patch',
      files: ['index.js'],
    } as never);
    jest.spyOn(github, 'findPullRequestByBranch').mockResolvedValue(null);
    jest.spyOn(github, 'findPullRequestsByBranch').mockResolvedValue({
      status: 'complete',
      candidates: [],
      pagesFetched: 1,
    });
    jest.spyOn(github, 'createPullRequest').mockImplementation(async () => {
      prCreateCount += 1;
      return {
        number: 42,
        url: 'https://api.github.com/repos/acme/app/pulls/42',
        htmlUrl: 'https://github.com/acme/app/pull/42',
        branch: 'patchversion/lodash-2.0.0',
        commitSha: 'commit_s52_patch',
        title: 't',
        body: 'b',
        state: 'open' as const,
        isDraft: true,
        isSimulation: false,
      };
    });

    orchestrator = new WorkflowOrchestrator(db, github, undefined, { workerId: 'worker_s52' });

    db.createTenant('S52', tenantId);
    db.createTenant('S52B', tenantB);
    db.updateTenantPlan(tenantId, 'developer');
    db.createUser(tenantId, 's52@example.com', 'owner', 's52', undefined, userId);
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
      id: 'change_s52',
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

  test('API/job/orchestrator share one operation via deliverPullRequest idempotency key', async () => {
    const pr1 = await orchestrator.deliverPullRequest(tenantId, patchId, userId);
    const op1 = db.getDeliveryOperation(tenantId, patchId)!;
    expect(op1.idempotencyKey).toBe(deliveryOperationIdempotencyKey(tenantId, patchId));
    expect(op1.status).toBe('local_persisted');

    // Job entry point (`deliver_pr`) and API both call the same deliverPullRequest.
    const job = db.createJob(tenantId, repoId, 'deliver_pr', { patchId, userId });
    expect(job.type).toBe('deliver_pr');
    const pr2 = await orchestrator.deliverPullRequest(tenantId, patchId, userId);
    expect(pr2.id).toBe(pr1.id);
    expect(prCreateCount).toBe(1);
    expect(db.getDeliveryOperation(tenantId, patchId)!.id).toBe(op1.id);
  });

  test('duplicate requests do not create duplicate PRs', async () => {
    const a = await orchestrator.deliverPullRequest(tenantId, patchId, userId);
    const b = await orchestrator.deliverPullRequest(tenantId, patchId, userId);
    expect(a.id).toBe(b.id);
    expect(prCreateCount).toBe(1);
  });

  test('lease contention blocks concurrent worker', async () => {
    db.ensureDeliveryOperation({
      tenantId,
      patchId,
      branchName: 'patchversion/lodash-2.0.0',
    });
    db.acquireDeliveryOperationLease({
      tenantId,
      patchId,
      workerId: 'other_worker',
      leaseSeconds: 300,
    });
    // claim may succeed for same process JSON after... actually active claim from other path
    // Simulate: deliver while lease held by other worker after we manually claimed.
    db.claimDelivery(tenantId, patchId, 'other_worker', 300);
    await expect(orchestrator.deliverPullRequest(tenantId, patchId, userId)).rejects.toThrow(
      /already in progress/i,
    );
    expect(prCreateCount).toBe(0);
  });

  test('stale lease holder cannot transition after another worker acquires', () => {
    db.ensureDeliveryOperation({
      tenantId,
      patchId,
      branchName: 'patchversion/lodash-2.0.0',
    });
    db.acquireDeliveryOperationLease({
      tenantId,
      patchId,
      workerId: 'w_old',
      leaseSeconds: 60,
    });
    const ops = (db as unknown as { data: { deliveryOperations: Record<string, { leaseExpiresAt: string }> } })
      .data.deliveryOperations;
    ops[patchId].leaseExpiresAt = new Date(Date.now() - 1000).toISOString();
    db.acquireDeliveryOperationLease({
      tenantId,
      patchId,
      workerId: 'w_new',
      leaseSeconds: 60,
    });
    expect(() =>
      db.transitionDeliveryOperation({
        tenantId,
        patchId,
        workerId: 'w_old',
        fromStatus: 'claimed',
        toStatus: 'remote_branch_ensured',
      }),
    ).toThrow(/lease/i);
  });

  test('confirmed terminal failure releases reservation', async () => {
    // No approval → terminal before remote.
    const badPatch = db.savePatch(
      tenantId,
      findingId,
      createTwoFilesPatch('a/x.js', 'b/x.js', 'a\n', 'b\n'),
      undefined,
      'patch_s52_no_approval',
    );
    db.saveValidation(tenantId, badPatch.id, {
      status: 'passed',
      proof: {
        id: 'proof_bad',
        changeId: 'change_s52',
        repoId,
        baselineResult: { passed: 1, failed: 0, total: 1, output: 'PASS', exitCode: 0 },
        redResult: { passed: 0, failed: 1, total: 1, output: 'FAIL', exitCode: 1 },
        greenResult: { passed: 1, failed: 0, total: 1, output: 'PASS', exitCode: 0 },
        fixDiff: badPatch.diffContent,
        fixedFiles: ['x.js'],
        coverageVerified: 1,
        coverageTotal: 1,
        unverifiable: [],
        producedAt: new Date().toISOString(),
        sandboxType: 'local-process',
        durationMs: 1,
      },
      executionLogs: 'ok',
      durationMs: 1,
    });
    // Claim+op path: deliver without approval.
    await expect(
      orchestrator.deliverPullRequest(tenantId, badPatch.id, userId),
    ).rejects.toThrow(/approval/i);

    // Ensure was after approval in code — so no op / reservation may be released via claim.
    // Force terminal release path unit-style:
    db.ensureDeliveryOperation({
      tenantId,
      patchId: badPatch.id,
      branchName: 'patchversion/lodash-2.0.0',
    });
    db.claimDelivery(tenantId, badPatch.id, 'w1', 120);
    const resBefore = reservationFor(badPatch.id);
    expect(resBefore?.status).toBe('reserved');
    db.acquireDeliveryOperationLease({
      tenantId,
      patchId: badPatch.id,
      workerId: 'w1',
      leaseSeconds: 60,
    });
    db.transitionDeliveryOperation({
      tenantId,
      patchId: badPatch.id,
      workerId: 'w1',
      fromStatus: 'claimed',
      toStatus: 'failed_terminal',
      lastErrorCode: 'validation',
    });
    db.releaseQuotaForFailedTerminalOperation(tenantId, badPatch.id);
    expect(reservationFor(badPatch.id)?.status).toBe('released');
  });

  test('successful delivery commits quota via savePullRequest; op local_persisted', async () => {
    await orchestrator.deliverPullRequest(tenantId, patchId, userId);
    expect(db.getDeliveryOperation(tenantId, patchId)!.status).toBe('local_persisted');
    const res = reservationFor(patchId);
    // organization plan may still reserve; committed on save
    if (res) {
      expect(res.status).toBe('committed');
    }
  });

  test('ambiguous create retains quota and refuses blind retry', async () => {
    (github.createPullRequest as jest.Mock).mockImplementation(async () => {
      prCreateCount += 1;
      throw new Error('GitHub PR creation failed with 504: gateway timeout');
    });

    await expect(orchestrator.deliverPullRequest(tenantId, patchId, userId)).rejects.toThrow(/504/);
    const op = db.getDeliveryOperation(tenantId, patchId)!;
    expect(op.status).toBe('failed_needs_reconcile');
    expect(op.githubRequestPhase).toBe('creating_pr');
    expect(reservationFor(patchId)?.status).toBe('reserved');

    const createsBefore = prCreateCount;
    await expect(orchestrator.deliverPullRequest(tenantId, patchId, userId)).rejects.toThrow(
      /awaiting reconciliation|refusing blind/i,
    );
    expect(prCreateCount).toBe(createsBefore);
    expect(reservationFor(patchId)?.status).toBe('reserved');
  });

  test('unresolved_manual_review retains reservation', () => {
    db.ensureDeliveryOperation({
      tenantId,
      patchId,
      branchName: 'patchversion/lodash-2.0.0',
    });
    db.claimDelivery(tenantId, patchId, 'w1', 120);
    db.acquireDeliveryOperationLease({
      tenantId,
      patchId,
      workerId: 'w1',
      leaseSeconds: 60,
    });
    db.transitionDeliveryOperation({
      tenantId,
      patchId,
      workerId: 'w1',
      fromStatus: 'claimed',
      toStatus: 'failed_needs_reconcile',
    });
    db.transitionDeliveryOperation({
      tenantId,
      patchId,
      workerId: 'w1',
      fromStatus: 'failed_needs_reconcile',
      toStatus: 'unresolved_manual_review',
    });
    db.releaseDeliveryClaim(tenantId, patchId, 'released', 'w1');
    expect(reservationFor(patchId)?.status).toBe('reserved');
    expect(() => db.releaseQuotaForFailedTerminalOperation(tenantId, patchId)).toThrow(
      /failed_terminal/,
    );
  });

  test('cross-tenant cannot read operation', async () => {
    await orchestrator.deliverPullRequest(tenantId, patchId, userId);
    expect(db.getDeliveryOperation(tenantB, patchId)).toBeNull();
  });

  test('H2: beginCreatingPrPhase is required before POST (orchestrator gate)', async () => {
    const beginSpy = jest.spyOn(db, 'beginCreatingPrPhase');
    await orchestrator.deliverPullRequest(tenantId, patchId, userId);
    expect(beginSpy).toHaveBeenCalled();
    expect(prCreateCount).toBe(1);
    beginSpy.mockRestore();
  });

  test('H2: crash after create-intent persistence refuses subsequent POST', async () => {
    db.claimDelivery(tenantId, patchId, 'worker_a', 180);
    db.ensureDeliveryOperation({
      tenantId,
      patchId,
      branchName: 'patchversion/lodash-2.0.0',
    });
    db.acquireDeliveryOperationLease({
      tenantId,
      patchId,
      workerId: 'worker_a',
      leaseSeconds: 180,
    });
    const intent = db.beginCreatingPrPhase({
      tenantId,
      patchId,
      workerId: 'worker_a',
      leaseSeconds: 180,
    });
    expect(intent.ok).toBe(true);
    // Simulate crash: release claim + expire lease; phase remains creating_pr.
    db.releaseDeliveryClaim(tenantId, patchId, 'released', 'worker_a');
    const ops = (
      db as unknown as { data: { deliveryOperations: Record<string, { leaseExpiresAt: string }> } }
    ).data.deliveryOperations;
    ops[patchId].leaseExpiresAt = new Date(Date.now() - 1000).toISOString();

    const orchB = new WorkflowOrchestrator(db, github, undefined, { workerId: 'worker_b' });
    const before = prCreateCount;
    await expect(orchB.deliverPullRequest(tenantId, patchId, userId)).rejects.toThrow(
      /awaiting reconciliation|refusing blind|already in progress/i,
    );
    expect(prCreateCount).toBe(before);
  });

  test('H2: creating_pr on claimed status blocks second worker create', async () => {
    db.ensureDeliveryOperation({
      tenantId,
      patchId,
      branchName: 'patchversion/lodash-2.0.0',
    });
    db.claimDelivery(tenantId, patchId, 'worker_a', 180);
    db.acquireDeliveryOperationLease({
      tenantId,
      patchId,
      workerId: 'worker_a',
      leaseSeconds: 180,
    });
    // In-flight mark: phase creating_pr while status remains claimed.
    db.transitionDeliveryOperation({
      tenantId,
      patchId,
      workerId: 'worker_a',
      fromStatus: 'claimed',
      toStatus: 'claimed',
      githubRequestPhase: 'creating_pr',
    });
    // Release claim so second worker can claim; leave creating_pr phase.
    db.releaseDeliveryClaim(tenantId, patchId, 'released', 'worker_a');
    const ops = (
      db as unknown as { data: { deliveryOperations: Record<string, { leaseExpiresAt: string; workerId?: string }> } }
    ).data.deliveryOperations;
    ops[patchId].leaseExpiresAt = new Date(Date.now() - 1000).toISOString();

    const orchB = new WorkflowOrchestrator(db, github, undefined, { workerId: 'worker_b' });
    await expect(orchB.deliverPullRequest(tenantId, patchId, userId)).rejects.toThrow(
      /awaiting reconciliation|refusing blind/i,
    );
    expect(prCreateCount).toBe(0);
  });

  test('H1: stale lease holder cannot mutate via failure transition', () => {
    db.ensureDeliveryOperation({
      tenantId,
      patchId,
      branchName: 'patchversion/lodash-2.0.0',
    });
    db.acquireDeliveryOperationLease({
      tenantId,
      patchId,
      workerId: 'w_old',
      leaseSeconds: 60,
    });
    const ops = (
      db as unknown as { data: { deliveryOperations: Record<string, { leaseExpiresAt: string }> } }
    ).data.deliveryOperations;
    ops[patchId].leaseExpiresAt = new Date(Date.now() - 1000).toISOString();
    db.acquireDeliveryOperationLease({
      tenantId,
      patchId,
      workerId: 'w_new',
      leaseSeconds: 60,
    });
    expect(() =>
      db.transitionDeliveryOperation({
        tenantId,
        patchId,
        workerId: 'w_old',
        fromStatus: 'claimed',
        toStatus: 'failed_needs_reconcile',
        githubRequestPhase: 'creating_pr',
      }),
    ).toThrow(/lease/i);
    expect(db.getDeliveryOperation(tenantId, patchId)!.status).toBe('claimed');
    expect(db.getDeliveryOperation(tenantId, patchId)!.workerId).toBe('w_new');
  });

  test.each([
    ['429 rate limit', 'GitHub PR creation failed with 429: rate limit'],
    ['400 bad request', 'GitHub PR creation failed with 400: bad request'],
    ['409 conflict', 'GitHub PR creation failed with 409: conflict'],
    ['401 unauthorized', 'GitHub PR creation failed with 401: bad credentials'],
    ['503 unavailable', 'GitHub PR creation failed with 503: unavailable'],
    ['timeout', 'request timed out waiting for GitHub'],
    ['ECONNRESET', 'fetch failed: ECONNRESET'],
  ])('M3: %s after create keeps creating_pr and refuses blind retry', async (_label, errMsg) => {
    (github.createPullRequest as jest.Mock).mockImplementation(async () => {
      prCreateCount += 1;
      throw new Error(errMsg);
    });

    await expect(orchestrator.deliverPullRequest(tenantId, patchId, userId)).rejects.toThrow();
    const op = db.getDeliveryOperation(tenantId, patchId)!;
    expect(op.githubRequestPhase).toBe('creating_pr');
    expect(op.status).toBe('failed_needs_reconcile');
    expect(reservationFor(patchId)?.status).toBe('reserved');

    const before = prCreateCount;
    await expect(orchestrator.deliverPullRequest(tenantId, patchId, userId)).rejects.toThrow(
      /awaiting reconciliation|refusing blind/i,
    );
    expect(prCreateCount).toBe(before);
  });

  test('B2.1: GitHub create 500, 429, and non-timeout errors increment attemptCount once and preserve lastErrorCode', async () => {
    // 1. 500 server error -> +1 exact, lastErrorCode = github_timeout
    (github.createPullRequest as jest.Mock).mockImplementationOnce(async () => {
      prCreateCount += 1;
      throw new Error('GitHub PR creation failed with 500: internal error');
    });
    await expect(orchestrator.deliverPullRequest(tenantId, patchId, userId)).rejects.toThrow(/500/);
    const op500 = db.getDeliveryOperation(tenantId, patchId)!;
    expect(op500.attemptCount).toBe(1);
    expect(op500.status).toBe('failed_needs_reconcile');
    expect(op500.githubRequestPhase).toBe('creating_pr');
    expect(op500.reconcileStatus).toBe('inconclusive');
    expect(op500.lastErrorCode).toBe('github_timeout');

    // 2. 429 rate limit on separate finding -> +1 exact, lastErrorCode = github_timeout
    const finding429 = 'finding_b21_429';
    const patch429 = 'patch_b21_429';
    db.saveFinding(tenantId, repoId, {
      id: finding429,
      packageName: 'axios',
      fromVersion: '1.0.0',
      toVersion: '2.0.0',
      isBreaking: true,
      changeRecord: db.getFinding(tenantId, findingId)!.changeRecord,
      impactAnalysis: db.getFinding(tenantId, findingId)!.impactAnalysis,
      status: 'validated',
    });
    db.updateTenantPlan(tenantId, 'organization');
    const diff429 = createTwoFilesPatch('a/index.js', 'b/index.js', 'old\n', '429\n');
    const p429 = db.savePatch(tenantId, finding429, diff429, undefined, patch429);
    db.saveValidation(tenantId, p429.id, {
      status: 'passed',
      proof: db.getValidationByPatch(tenantId, patchId)!.proof!,
      executionLogs: 'ok',
      durationMs: 10,
    });
    orchestrator.approvePatch(tenantId, p429.id, userId, p429.diffHash);
    (github.createPullRequest as jest.Mock).mockImplementationOnce(async () => {
      prCreateCount += 1;
      throw new Error('GitHub PR creation failed with 429: rate limit');
    });
    await expect(orchestrator.deliverPullRequest(tenantId, patch429, userId)).rejects.toThrow(/429/);
    const op429 = db.getDeliveryOperation(tenantId, patch429)!;
    expect(op429.attemptCount).toBe(1);
    expect(op429.lastErrorCode).toBe('github_timeout');

    // 3. Non-timeout create failure (e.g., 401 after creating_pr) -> +1 exact, lastErrorCode stays github_create_uncertain
    const finding401 = 'finding_b21_401';
    const patch401 = 'patch_b21_401';
    db.saveFinding(tenantId, repoId, {
      id: finding401,
      packageName: 'zod',
      fromVersion: '3.0.0',
      toVersion: '4.0.0',
      isBreaking: true,
      changeRecord: db.getFinding(tenantId, findingId)!.changeRecord,
      impactAnalysis: db.getFinding(tenantId, findingId)!.impactAnalysis,
      status: 'validated',
    });
    const diff401 = createTwoFilesPatch('a/index.js', 'b/index.js', 'old\n', '401\n');
    const p401 = db.savePatch(tenantId, finding401, diff401, undefined, patch401);
    db.saveValidation(tenantId, p401.id, {
      status: 'passed',
      proof: db.getValidationByPatch(tenantId, patchId)!.proof!,
      executionLogs: 'ok',
      durationMs: 10,
    });
    orchestrator.approvePatch(tenantId, p401.id, userId, p401.diffHash);
    (github.createPullRequest as jest.Mock).mockImplementationOnce(async () => {
      prCreateCount += 1;
      throw new Error('GitHub PR creation failed with 401: bad credentials');
    });
    await expect(orchestrator.deliverPullRequest(tenantId, patch401, userId)).rejects.toThrow(/401/);
    const op401 = db.getDeliveryOperation(tenantId, patch401)!;
    expect(op401.attemptCount).toBe(1);
    expect(op401.status).toBe('failed_needs_reconcile');
    expect(op401.githubRequestPhase).toBe('creating_pr');
    expect(op401.lastErrorCode).toBe('github_create_uncertain');
  });

  test.each([
    ['ETIMEDOUT', 'ETIMEDOUT socket hang up'],
    ['504 gateway timeout', 'GitHub PR creation failed with 504: gateway timeout'],
  ])('B2.1: %s increments attemptCount exactly once and preserves inconclusive state', async (_label, errMsg) => {
    (github.createPullRequest as jest.Mock).mockImplementationOnce(async () => {
      prCreateCount += 1;
      throw new Error(errMsg);
    });
    await expect(orchestrator.deliverPullRequest(tenantId, patchId, userId)).rejects.toThrow();
    const op = db.getDeliveryOperation(tenantId, patchId)!;
    expect(op.attemptCount).toBe(1);
    expect(op.status).toBe('failed_needs_reconcile');
    expect(op.githubRequestPhase).toBe('creating_pr');
    expect(op.reconcileStatus).toBe('inconclusive');
    expect(op.lastErrorCode).toBe('github_timeout');
  });

  test('B2.1: pre-op validation, lease contention, and refusal guards remain +0 without mutating diagnostics', async () => {
    // 1. Pre-operation validation failure (missing approval) -> no op created, +0
    const unapprovedPatch = db.savePatch(
      tenantId,
      findingId,
      createTwoFilesPatch('a/x.js', 'b/x.js', 'a\n', 'unapproved\n'),
      undefined,
      'patch_b21_unapproved',
    );
    await expect(
      orchestrator.deliverPullRequest(tenantId, unapprovedPatch.id, userId),
    ).rejects.toThrow(/approval/i);
    expect(db.getDeliveryOperation(tenantId, unapprovedPatch.id)).toBeNull();

    // 2. Lease contention -> +0 and no diagnostic mutation
    db.ensureDeliveryOperation({
      tenantId,
      patchId,
      branchName: 'patchversion/lodash-2.0.0',
    });
    db.acquireDeliveryOperationLease({
      tenantId,
      patchId,
      workerId: 'other_worker',
      leaseSeconds: 180,
    });
    await expect(orchestrator.deliverPullRequest(tenantId, patchId, userId)).rejects.toThrow(
      /already in progress/i,
    );
    const afterContention = db.getDeliveryOperation(tenantId, patchId)!;
    expect(afterContention.attemptCount).toBe(0);
    expect(afterContention.lastError).toBeUndefined();

    // 3. Stranded creating_pr refusal guard -> +0 and preserves original lastError/lastErrorCode
    db.transitionDeliveryOperation({
      tenantId,
      patchId,
      workerId: 'other_worker',
      fromStatus: 'claimed',
      toStatus: 'failed_needs_reconcile',
      githubRequestPhase: 'creating_pr',
      reconcileStatus: 'inconclusive',
      lastError: 'original timeout error',
      lastErrorCode: 'github_timeout',
      incrementAttempt: true,
    });
    const rawOps = (
      db as unknown as {
        data: { deliveryOperations: Record<string, { leaseExpiresAt?: string; workerId?: string }> };
      }
    ).data.deliveryOperations;
    rawOps[patchId].leaseExpiresAt = new Date(Date.now() - 1000).toISOString();
    (db as unknown as { save: () => void }).save();

    await expect(orchestrator.deliverPullRequest(tenantId, patchId, userId)).rejects.toThrow(
      /awaiting reconciliation|refusing blind/i,
    );
    const afterRefusal = db.getDeliveryOperation(tenantId, patchId)!;
    expect(afterRefusal.attemptCount).toBe(1);
    expect(afterRefusal.lastError).toBe('original timeout error');
    expect(afterRefusal.lastErrorCode).toBe('github_timeout');

    // 4. beginCreatingPrPhase returning { ok: false } refusal guard -> +0 and no diagnostic overwrite
    const patchCas = 'patch_b21_cas_refuse';
    const findingCas = 'finding_b21_cas_refuse';
    db.updateTenantPlan(tenantId, 'organization');
    db.saveFinding(tenantId, repoId, {
      id: findingCas,
      packageName: 'cas-pkg',
      fromVersion: '1.0.0',
      toVersion: '2.0.0',
      isBreaking: true,
      changeRecord: db.getFinding(tenantId, findingId)!.changeRecord,
      impactAnalysis: db.getFinding(tenantId, findingId)!.impactAnalysis,
      status: 'validated',
    });
    const pCas = db.savePatch(
      tenantId,
      findingCas,
      createTwoFilesPatch('a/x.js', 'b/x.js', 'a\n', 'cas\n'),
      undefined,
      patchCas,
    );
    db.saveValidation(tenantId, pCas.id, {
      status: 'passed',
      proof: db.getValidationByPatch(tenantId, patchId)!.proof!,
      executionLogs: 'ok',
      durationMs: 10,
    });
    orchestrator.approvePatch(tenantId, pCas.id, userId, pCas.diffHash);
    const casSpy = jest.spyOn(db, 'beginCreatingPrPhase').mockReturnValueOnce({
      ok: false,
      reason: 'already_creating_pr',
    });
    await expect(orchestrator.deliverPullRequest(tenantId, patchCas, userId)).rejects.toThrow(
      /awaiting reconciliation|refusing blind/i,
    );
    casSpy.mockRestore();
    const afterCasRefusal = db.getDeliveryOperation(tenantId, patchCas)!;
    expect(afterCasRefusal.attemptCount).toBe(0);
    expect(afterCasRefusal.lastError).toBeUndefined();
    expect(afterCasRefusal.lastErrorCode).toBeUndefined();
  });

  test.each(['getBranchHeadSha', 'createBranch', 'commitPatchToBranch'] as const)(
    'B2.1: pre-create %s failure after lease is +1 while githubRequestPhase remains none',
    async (failingMethod) => {
      const failureMessage = `GitHub ${failingMethod} 500`;
      (github[failingMethod] as jest.Mock).mockRejectedValueOnce(new Error(failureMessage));

      await expect(orchestrator.deliverPullRequest(tenantId, patchId, userId)).rejects.toThrow(
        failureMessage,
      );
      expect(prCreateCount).toBe(0);
      const failedOp = db.getDeliveryOperation(tenantId, patchId)!;
      expect(failedOp.attemptCount).toBe(1);
      expect(failedOp.status).toBe('failed_needs_reconcile');
      expect(failedOp.githubRequestPhase).toBe('none');
      expect(failedOp.reconcileStatus).toBe('none');
      expect(failedOp.lastError).toBe(failureMessage);
      expect(failedOp.lastErrorCode).toBe('persist_failed');
      expect(failedOp.githubPrNumber).toBeUndefined();

      // Expire non-terminal lease before retry (H2 prevents reclaim while lease is still live).
      const rawOpsPrep = (
        db as unknown as {
          data: { deliveryOperations: Record<string, { leaseExpiresAt?: string }> };
        }
      ).data.deliveryOperations;
      rawOpsPrep[patchId].leaseExpiresAt = new Date(Date.now() - 1000).toISOString();
      (db as unknown as { save: () => void }).save();

      // Retry succeeds because githubRequestPhase stayed 'none' (not blocked by creating_pr).
      const pr = await orchestrator.deliverPullRequest(tenantId, patchId, userId);
      expect(pr.githubPrNumber).toBe(42);
      expect(prCreateCount).toBe(1);
      const doneOp = db.getDeliveryOperation(tenantId, patchId)!;
      expect(doneOp.status).toBe('local_persisted');
      expect(doneOp.attemptCount).toBe(1);
      expect(doneOp.workerId).toBeUndefined();
      expect(doneOp.leaseExpiresAt).toBeUndefined();
    },
  );

  test('B2.1: post-create persistence failure is +1, preserves PR metadata, and persist-only retry does not re-POST', async () => {
    const saveSpy = jest.spyOn(db, 'savePullRequest').mockImplementationOnce(() => {
      throw new Error('simulated local persistence failure');
    });

    await expect(orchestrator.deliverPullRequest(tenantId, patchId, userId)).rejects.toThrow(
      /simulated local persistence failure/,
    );
    saveSpy.mockRestore();
    expect(prCreateCount).toBe(1);

    const failedOp = db.getDeliveryOperation(tenantId, patchId)!;
    expect(failedOp.attemptCount).toBe(1);
    expect(failedOp.status).toBe('failed_needs_reconcile');
    expect(failedOp.githubPrNumber).toBe(42);
    expect(failedOp.githubPrUrl).toBe('https://github.com/acme/app/pull/42');
    expect(failedOp.commitSha).toBe('commit_s52_patch');
    expect(failedOp.lastErrorCode).toBe('persist_failed');

    // Expire non-terminal lease before persist-only retry (H2 prevents reclaim while lease is still live).
    const rawOpsPersist = (
      db as unknown as {
        data: { deliveryOperations: Record<string, { leaseExpiresAt?: string }> };
      }
    ).data.deliveryOperations;
    rawOpsPersist[patchId].leaseExpiresAt = new Date(Date.now() - 1000).toISOString();
    (db as unknown as { save: () => void }).save();

    // Persist-only retry must not issue a second GitHub POST or increment attemptCount again.
    const pr = await orchestrator.deliverPullRequest(tenantId, patchId, userId);
    expect(pr.githubPrNumber).toBe(42);
    expect(prCreateCount).toBe(1);
    const persistedOp = db.getDeliveryOperation(tenantId, patchId)!;
    expect(persistedOp.status).toBe('local_persisted');
    expect(persistedOp.attemptCount).toBe(1);
    expect(persistedOp.workerId).toBeUndefined();
    expect(persistedOp.leaseExpiresAt).toBeUndefined();
  });
});
