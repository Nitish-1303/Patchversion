import fs from 'fs';
import os from 'os';
import path from 'path';
import { createTwoFilesPatch } from 'diff';
import { PatchversionDatabase } from '../src/db/database';
import {
  JOB_LEASE_TIMEOUT_MS,
  JobLeaseError,
  JobTransitionError,
  calculateJobRetryDelayMs,
} from '../src/db/job-queue';
import { GitHubClient } from '../src/github/client';
import { OfflineMockTransport } from '../src/github/transport';
import { WorkflowOrchestrator } from '../src/jobs/orchestrator';
import {
  DeliveryReservationInvariantError,
  PatchPrConflictError,
} from '../src/jobs/delivery-errors';
import { PrIdentityMismatchError } from '../src/pr-bot/identity-marker';
import { QuotaExceededError } from '../src/billing/quota';
import type { JobRecord } from '@patchversion/shared';

type RawJobMap = { data: { jobs: Record<string, JobRecord> }; save: () => void };

describe('Batch 3 durable job queue parity (JSON store + WorkflowOrchestrator.processNextJob)', () => {
  let tmpDir: string;
  let db: PatchversionDatabase;
  let tenantId: string;
  let repoId: string;
  let userId: string;
  let findingId: string;
  let patchId: string;
  let github: GitHubClient;
  let orchestrator: WorkflowOrchestrator;
  let prCreateCount: number;

  function seedApprovedPatch(id: string, content: string, fId = findingId) {
    const sampleDiff = createTwoFilesPatch('a/index.js', 'b/index.js', 'old\n', content);
    const patch = db.savePatch(tenantId, fId, sampleDiff, undefined, id);
    db.saveValidation(tenantId, patch.id, {
      status: 'passed',
      proof: {
        id: `proof_${id}`,
        changeId: 'change_b3',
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
        durationMs: 50,
      },
      executionLogs: 'ok',
      durationMs: 50,
    });
    orchestrator.approvePatch(tenantId, patch.id, userId, patch.diffHash);
    return patch;
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-b3-queue-'));
    db = new PatchversionDatabase(tmpDir);
    prCreateCount = 0;

    const tenant = db.createTenant('Batch3 Tenant', 'ten_b3');
    tenantId = tenant.id;
    db.updateTenantPlan(tenantId, 'developer');
    const user = db.createUser(tenantId, 'b3@example.com', 'owner', 'b3', undefined, 'usr_b3');
    userId = user.id;
    const inst = db.saveInstallation(tenantId, 3001, 'acme');
    const repo = db.saveRepository(tenantId, inst.id, {
      id: 'repo_b3',
      githubRepoId: 3001,
      fullName: 'acme/app',
      owner: 'acme',
      name: 'app',
      defaultBranch: 'main',
      isPrivate: false,
      isDemo: true,
    });
    repoId = repo.id;

    const change = {
      id: 'change_b3',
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
    const finding = db.saveFinding(tenantId, repoId, {
      id: 'finding_b3',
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
    findingId = finding.id;

    github = new GitHubClient(
      { appId: '1', privateKey: 'x', webhookSecret: 's' },
      new OfflineMockTransport(),
    );
    jest.spyOn(github, 'isConfigured').mockReturnValue(false);
    jest.spyOn(github, 'getBranchHeadSha').mockResolvedValue('base_sha_b3');
    jest.spyOn(github, 'createBranch').mockResolvedValue(undefined as never);
    jest.spyOn(github, 'commitPatchToBranch').mockResolvedValue({
      commitSha: 'commit_b3_patch',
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
        number: 77,
        url: 'https://api.github.com/repos/acme/app/pulls/77',
        htmlUrl: 'https://github.com/acme/app/pull/77',
        branch: 'patchversion/lodash-2.0.0',
        commitSha: 'commit_b3_patch',
        title: 't',
        body: 'b',
        state: 'open' as const,
        isDraft: true,
        isSimulation: false,
      };
    });

    orchestrator = new WorkflowOrchestrator(db, github, undefined, { workerId: 'worker_b3_a' });
    patchId = seedApprovedPatch('patch_b3_a', 'new-a\n').id;
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('validates non-empty workerId across claim, renew, complete, and fail', () => {
    const job = db.createJob(tenantId, repoId, 'scan_dependencies', { step: 1 });
    for (const badWorker of ['', '   ', '\t\n', 'w\0bad']) {
      expect(() => db.claimNextJob(tenantId, badWorker)).toThrow(JobLeaseError);
    }

    const claimed = db.claimNextJob(tenantId, 'worker_1')!;
    expect(claimed.id).toBe(job.id);

    for (const badWorker of [undefined, '', '   ', 'w\0bad']) {
      expect(() => db.renewJobLease(tenantId, job.id, badWorker as string)).toThrow(JobLeaseError);
      expect(() => db.completeJob(tenantId, job.id, { ok: true }, badWorker)).toThrow(JobLeaseError);
      expect(() => db.failJob(tenantId, job.id, 'err', true, 0, badWorker)).toThrow(JobLeaseError);
    }

    const stillRunning = db.getJob(tenantId, job.id)!;
    expect(stillRunning.status).toBe('running');
    expect(stillRunning.lockedBy).toBe('worker_1');
  });

  test('claims queued jobs in deterministic FIFO order (runAfter ASC, createdAt ASC, id ASC) and defers future jobs', () => {
    const jLater = db.createJob(tenantId, repoId, 'scan_dependencies', { k: 'later' });
    const jTieB = db.createJob(tenantId, repoId, 'scan_dependencies', { k: 'tieB' });
    const jTieA = db.createJob(tenantId, repoId, 'scan_dependencies', { k: 'tieA' });
    const jFuture = db.createJob(tenantId, repoId, 'scan_dependencies', { k: 'future' });

    const raw = db as unknown as RawJobMap;
    const base = Date.now() - 60_000;
    raw.data.jobs[jLater.id].runAfter = new Date(base + 5_000).toISOString();
    raw.data.jobs[jLater.id].createdAt = new Date(base).toISOString();

    const tieRun = new Date(base + 1_000).toISOString();
    const tieCreated = new Date(base + 1_000).toISOString();
    raw.data.jobs[jTieA.id].runAfter = tieRun;
    raw.data.jobs[jTieA.id].createdAt = tieCreated;
    raw.data.jobs[jTieB.id].runAfter = tieRun;
    raw.data.jobs[jTieB.id].createdAt = tieCreated;

    raw.data.jobs[jFuture.id].runAfter = new Date(Date.now() + 300_000).toISOString();
    raw.save();

    const expectedTieOrder = [jTieA.id, jTieB.id].sort((a, b) => (a < b ? -1 : 1));
    expect(db.claimNextJob(tenantId, 'w1')?.id).toBe(expectedTieOrder[0]);
    expect(db.claimNextJob(tenantId, 'w1')?.id).toBe(expectedTieOrder[1]);
    expect(db.claimNextJob(tenantId, 'w1')?.id).toBe(jLater.id);
    expect(db.claimNextJob(tenantId, 'w1')).toBeNull();
    expect(db.getJob(tenantId, jFuture.id)?.status).toBe('queued');
  });

  test('single-pass expired lease recovery marks exhausted jobs failed with cleared lock fields and reclaims eligible jobs', () => {
    const exhausted = db.createJob(tenantId, repoId, 'scan_dependencies', { k: 'exhausted' }, 1);
    const recoverable = db.createJob(tenantId, repoId, 'scan_dependencies', { k: 'recoverable' }, 3);

    expect(db.claimNextJob(tenantId, 'w_old')?.id).toBe(exhausted.id);
    expect(db.claimNextJob(tenantId, 'w_old')?.id).toBe(recoverable.id);

    const raw = db as unknown as RawJobMap;
    const expiredIso = new Date(Date.now() - JOB_LEASE_TIMEOUT_MS - 5_000).toISOString();
    raw.data.jobs[exhausted.id].lockedAt = expiredIso;
    raw.data.jobs[recoverable.id].lockedAt = expiredIso;
    raw.save();

    const reclaimed = db.claimNextJob(tenantId, 'w_new');
    expect(reclaimed?.id).toBe(recoverable.id);
    expect(reclaimed?.status).toBe('running');
    expect(reclaimed?.attempts).toBe(2);
    expect(reclaimed?.lockedBy).toBe('w_new');

    const failedExhausted = db.getJob(tenantId, exhausted.id)!;
    expect(failedExhausted.status).toBe('failed');
    expect(failedExhausted.lockedAt).toBeUndefined();
    expect(failedExhausted.lockedBy).toBeUndefined();
    expect(failedExhausted.error).toMatch(/abandoned/i);
  });

  test('multi-instance JSON reload sees disk updates and returns defensive clones', () => {
    const db2 = new PatchversionDatabase(tmpDir);
    const created = db.createJob(tenantId, repoId, 'scan_dependencies', { k: 'reload' });
    const seen = db2.getJob(tenantId, created.id);
    expect(seen?.id).toBe(created.id);
    expect(db2.listJobs(tenantId, repoId).map((j) => j.id)).toContain(created.id);

    // Mutating returned object does not mutate internal store state
    seen!.status = 'cancelled';
    expect(db2.getJob(tenantId, created.id)?.status).toBe('queued');
  });

  test('renewJobLease extends active owner lease and fences wrong/expired/non-running callers', () => {
    const job = db.createJob(tenantId, repoId, 'scan_dependencies', { k: 'renew' });
    expect(() => db.renewJobLease(tenantId, job.id, 'w1')).toThrow(JobTransitionError);

    db.claimNextJob(tenantId, 'w1');
    const raw = db as unknown as RawJobMap;
    const oldLockedAt = new Date(Date.now() - 120_000).toISOString();
    raw.data.jobs[job.id].lockedAt = oldLockedAt;
    raw.save();

    expect(() => db.renewJobLease(tenantId, job.id, 'w_other')).toThrow(JobLeaseError);

    const renewed = db.renewJobLease(tenantId, job.id, 'w1');
    expect(new Date(renewed.lockedAt!).getTime()).toBeGreaterThan(new Date(oldLockedAt).getTime());
    expect(renewed.lockedBy).toBe('w1');

    raw.data.jobs[job.id].lockedAt = new Date(Date.now() - JOB_LEASE_TIMEOUT_MS - 5_000).toISOString();
    raw.save();
    expect(() => db.renewJobLease(tenantId, job.id, 'w1')).toThrow(JobLeaseError);
  });

  test('stale worker cannot complete or fail a reclaimed job; terminal and queued jobs reject illegal transitions', () => {
    const job = db.createJob(tenantId, repoId, 'scan_dependencies', { k: 'fence' });
    // Queued job rejects complete/fail
    expect(() => db.completeJob(tenantId, job.id, { ok: true }, 'w1')).toThrow(JobTransitionError);
    expect(() => db.completeJob(tenantId, job.id, { ok: true })).toThrow(JobTransitionError);
    expect(() => db.failJob(tenantId, job.id, 'nope', true, 0, 'w1')).toThrow(JobTransitionError);

    db.claimNextJob(tenantId, 'worker_a');
    const raw = db as unknown as RawJobMap;
    raw.data.jobs[job.id].lockedAt = new Date(Date.now() - JOB_LEASE_TIMEOUT_MS - 5_000).toISOString();
    raw.save();

    // Expired worker_a cannot complete or fail even before reclaim
    expect(() => db.completeJob(tenantId, job.id, { late: true }, 'worker_a')).toThrow(JobLeaseError);
    expect(() => db.failJob(tenantId, job.id, 'late fail', true, 0, 'worker_a')).toThrow(JobLeaseError);

    // worker_b reclaims
    const reclaimed = db.claimNextJob(tenantId, 'worker_b')!;
    expect(reclaimed.lockedBy).toBe('worker_b');

    // Stale worker_a cannot mutate worker_b's running job
    expect(() => db.completeJob(tenantId, job.id, { stolen: true }, 'worker_a')).toThrow(JobLeaseError);
    expect(() => db.failJob(tenantId, job.id, 'stale fail', true, 0, 'worker_a')).toThrow(JobLeaseError);
    const active = db.getJob(tenantId, job.id)!;
    expect(active.status).toBe('running');
    expect(active.lockedBy).toBe('worker_b');
    expect(active.result).toBeUndefined();

    // worker_b completes
    db.completeJob(tenantId, job.id, { winner: 'worker_b' }, 'worker_b');

    // Terminal completed job rejects failJob (with or without workerId) and worker-owned completeJob
    expect(() => db.failJob(tenantId, job.id, 'post-complete', true, 0, 'worker_b')).toThrow(JobTransitionError);
    expect(() => db.failJob(tenantId, job.id, 'post-complete', false, 0)).toThrow(JobTransitionError);
    expect(() => db.completeJob(tenantId, job.id, { overwrite: true }, 'worker_b')).toThrow(JobTransitionError);
    // Legacy no-workerId repeated completion on completed job is an immutable no-op
    db.completeJob(tenantId, job.id, { overwrite: true });
    expect(db.getJob(tenantId, job.id)?.result).toEqual({ winner: 'worker_b' });

    // Failed and cancelled jobs reject both completeJob (with and without workerId) and failJob
    for (const termStatus of ['failed', 'cancelled'] as const) {
      const termJob = db.createJob(tenantId, repoId, 'scan_dependencies', { k: termStatus });
      raw.data.jobs[termJob.id].status = termStatus;
      raw.save();
      expect(() => db.completeJob(tenantId, termJob.id, { x: 1 })).toThrow(JobTransitionError);
      expect(() => db.completeJob(tenantId, termJob.id, { x: 1 }, 'w1')).toThrow(JobTransitionError);
      expect(() => db.failJob(tenantId, termJob.id, 'again', true, 0, 'w1')).toThrow(JobTransitionError);
    }
  });

  test('preserves falsy JSON results (0, false, empty string) and applies unified retry backoff', () => {
    for (const falsyResult of [0, false, ''] as const) {
      const job = db.createJob(tenantId, repoId, 'scan_dependencies', { v: falsyResult });
      db.claimNextJob(tenantId, 'w1');
      db.completeJob(tenantId, job.id, falsyResult, 'w1');
      const done = db.getJob(tenantId, job.id)!;
      expect(done.status).toBe('completed');
      expect(done.result).toBe(falsyResult);
    }

    expect(calculateJobRetryDelayMs(1)).toBe(2000);
    expect(calculateJobRetryDelayMs(2)).toBe(4000);
    expect(calculateJobRetryDelayMs(3)).toBe(8000);
    expect(calculateJobRetryDelayMs(2, 0)).toBe(0);
    expect(calculateJobRetryDelayMs(2, 5000)).toBe(5000);

    const retryJob = db.createJob(tenantId, repoId, 'scan_dependencies', { k: 'backoff' }, 3);
    db.claimNextJob(tenantId, 'w1');
    const beforeMs = Date.now();
    db.failJob(tenantId, retryJob.id, 'transient', true, undefined, 'w1');
    const queued = db.getJob(tenantId, retryJob.id)!;
    expect(queued.status).toBe('queued');
    const delay = new Date(queued.runAfter).getTime() - beforeMs;
    expect(delay).toBeGreaterThanOrEqual(1500);
    expect(delay).toBeLessThan(10_000);
  });

  test('processNextJob deliver_pr happy path and idempotent already-persisted replay respect Batch 1 and Batch 2', async () => {
    const job1 = db.createJob(tenantId, repoId, 'deliver_pr', { patchId, userId });
    const processed1 = await orchestrator.processNextJob(tenantId);
    expect(processed1?.id).toBe(job1.id);
    expect(prCreateCount).toBe(1);

    const done1 = db.getJob(tenantId, job1.id)!;
    expect(done1.status).toBe('completed');
    expect(done1.result).toMatchObject({ prNumber: 77, prUrl: 'https://github.com/acme/app/pull/77' });

    const op1 = db.getDeliveryOperation(tenantId, patchId)!;
    expect(op1.status).toBe('local_persisted');
    expect(op1.attemptCount).toBe(0);
    expect(op1.workerId).toBeUndefined();
    expect(op1.leaseExpiresAt).toBeUndefined();

    // Second deliver_pr job for the same already-persisted patch returns idempotently with 0 extra GitHub POSTs
    const job2 = db.createJob(tenantId, repoId, 'deliver_pr', { patchId, userId });
    await orchestrator.processNextJob(tenantId);
    expect(prCreateCount).toBe(1);
    expect(db.getJob(tenantId, job2.id)?.status).toBe('completed');
  });

  test('processNextJob marks terminal delivery-operation and typed non-retryable errors as failed immediately without retry churn', async () => {
    // 1. Terminal failed_terminal delivery_operation -> job immediately failed (no retry)
    expect(db.claimDelivery(tenantId, patchId, 'w_setup', 180)).toBe(true);
    db.ensureDeliveryOperation({ tenantId, patchId, branchName: 'patchversion/lodash-2.0.0' });
    db.acquireDeliveryOperationLease({ tenantId, patchId, workerId: 'w_setup', leaseSeconds: 180 });
    db.transitionDeliveryOperation({
      tenantId,
      patchId,
      workerId: 'w_setup',
      fromStatus: 'claimed',
      toStatus: 'failed_terminal',
      lastError: 'permanent failure',
    });
    db.releaseDeliveryClaim(tenantId, patchId, 'released', 'w_setup');

    const termJob = db.createJob(tenantId, repoId, 'deliver_pr', { patchId, userId }, 3);
    await orchestrator.processNextJob(tenantId);
    const afterTerm = db.getJob(tenantId, termJob.id)!;
    expect(afterTerm.status).toBe('failed');
    expect(afterTerm.attempts).toBe(1);
    expect(db.getDeliveryOperation(tenantId, patchId)?.attemptCount).toBe(0);
    expect(db.getDeliveryOperation(tenantId, patchId)?.status).toBe('failed_terminal');

    // 2. Typed non-retryable errors (Batch 1/2/quota/identity) + unknown job type
    const typedErrors: Error[] = [
      new PatchPrConflictError({
        findingId,
        requestedPatchId: patchId,
        existingPatchId: 'patch_sibling',
        existingPullRequestId: 'pr_existing',
      }),
      new DeliveryReservationInvariantError({
        reason: 'missing_reservation',
        tenantId,
        patchId,
        reservationId: 'qres_missing',
      }),
      new PrIdentityMismatchError('missing_marker', 'mismatch'),
      new QuotaExceededError('developer', 5, 5),
    ];

    for (const err of typedErrors) {
      const j = db.createJob(tenantId, repoId, 'deliver_pr', { patchId, userId }, 3);
      const spy = jest.spyOn(orchestrator, 'deliverPullRequest').mockRejectedValueOnce(err);
      await orchestrator.processNextJob(tenantId);
      spy.mockRestore();
      const after = db.getJob(tenantId, j.id)!;
      expect(after.status).toBe('failed');
      expect(after.attempts).toBe(1);
    }

    // Unknown job type is also non-retryable (typed code UNKNOWN_JOB_TYPE)
    const unknownJob = db.createJob(tenantId, repoId, 'analyze_impact', {}, 3);
    await orchestrator.processNextJob(tenantId);
    expect(db.getJob(tenantId, unknownJob.id)?.status).toBe('failed');
    expect(db.getJob(tenantId, unknownJob.id)?.attempts).toBe(1);
  });

  test('processNextJob requeues transient deliver_pr failure while preserving Batch 2 attemptCount (+1) and handles completion lease loss safely', async () => {
    // 1. Transient GitHub 500 during createPullRequest -> job requeued, delivery_op attemptCount === 1
    (github.createPullRequest as jest.Mock).mockRejectedValueOnce(
      new Error('GitHub PR creation failed with 500'),
    );
    const transientJob = db.createJob(tenantId, repoId, 'deliver_pr', { patchId, userId }, 3);
    await orchestrator.processNextJob(tenantId);
    const afterTransient = db.getJob(tenantId, transientJob.id)!;
    expect(afterTransient.status).toBe('queued');
    expect(afterTransient.attempts).toBe(1);
    expect(db.getDeliveryOperation(tenantId, patchId)?.attemptCount).toBe(1);
    expect(db.getDeliveryOperation(tenantId, patchId)?.status).toBe('failed_needs_reconcile');

    // 2. Stale worker completing processNextJob after lease loss to worker_b must NOT clobber worker_b or call failJob
    const jobLease = db.createJob(tenantId, repoId, 'deliver_pr', { patchId, userId }, 3);
    const raw = db as unknown as RawJobMap;
    // Defer transientJob so jobLease is claimed first
    raw.data.jobs[transientJob.id].runAfter = new Date(Date.now() + 600_000).toISOString();
    raw.save();

    const failSpy = jest.spyOn(db, 'failJob');
    const deliverSpy = jest
      .spyOn(orchestrator, 'deliverPullRequest')
      .mockImplementationOnce(async () => {
        // Simulate worker_a's job lease expiring and worker_b reclaiming while deliverPullRequest was running
        raw.data.jobs[jobLease.id].lockedAt = new Date(
          Date.now() - JOB_LEASE_TIMEOUT_MS - 5_000,
        ).toISOString();
        raw.save();
        const reclaimed = db.claimNextJob(tenantId, 'worker_b3_b');
        expect(reclaimed?.id).toBe(jobLease.id);
        expect(reclaimed?.lockedBy).toBe('worker_b3_b');
        return {
          id: 'pr_sim',
          tenantId,
          repositoryId: repoId,
          findingId,
          patchId,
          approvalId: 'appr_sim',
          githubPrNumber: 77,
          githubPrUrl: 'https://github.com/acme/app/pull/77',
          branchName: 'patchversion/lodash-2.0.0',
          commitSha: 'commit_b3_patch',
          title: 't',
          body: 'b',
          status: 'open' as const,
          isDraft: true,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
      });

    await orchestrator.processNextJob(tenantId);
    deliverSpy.mockRestore();

    // Must not have called failJob when completeJob threw JobLeaseError
    expect(failSpy).not.toHaveBeenCalled();
    failSpy.mockRestore();

    // worker_b still cleanly owns the running job
    const jobAfter = db.getJob(tenantId, jobLease.id)!;
    expect(jobAfter.status).toBe('running');
    expect(jobAfter.lockedBy).toBe('worker_b3_b');
    expect(jobAfter.result).toBeUndefined();
  });
});
