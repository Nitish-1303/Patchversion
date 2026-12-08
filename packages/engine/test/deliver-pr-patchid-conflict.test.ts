import fs from 'fs';
import path from 'path';
import os from 'os';
import { createTwoFilesPatch } from 'diff';
import { PatchversionDatabase } from '../src/db/database';
import { GitHubClient } from '../src/github/client';
import { OfflineMockTransport } from '../src';
import { WorkflowOrchestrator, PatchPrConflictError } from '../src/jobs/orchestrator';

/**
 * Regression: single-process delivery hardening for patchId-scoped finding PRs.
 *
 * Guarantees under test (one Node process + PatchversionDatabase JSON store + one
 * WorkflowOrchestrator): same-patch idempotency; different-patch PatchPrConflictError;
 * finding+patch inFlight coordination; JSON sibling-claim refuse; claim release/retry;
 * empty-state concurrent sibling delivery persists at most one local PR.
 *
 * Unsupported / not proven here: multi-process JSON claim TOCTOU; PostgreSQL
 * concurrent workers both claiming different patches for one finding (no
 * UNIQUE(finding_id)); monthly PR quota oversubscribe; orphan GitHub PR/branch if
 * a loser created remote work before local conflict (multi-worker residual).
 */
describe('deliverPullRequest patchId conflict + concurrency', () => {
  let tmpDir: string;
  let db: PatchversionDatabase;
  let github: GitHubClient;
  let orchestrator: WorkflowOrchestrator;
  let mockTransport: OfflineMockTransport;
  let prCreateCount: number;
  let failNextPrCreate: boolean;

  const tenantId = 'ten_patchid_conflict';
  const userId = 'usr_patchid_conflict';
  const repoId = 'repo_patchid_conflict';
  const findingId = 'finding_patchid_conflict';
  const patchIdA = 'patch_conflict_a';
  const patchIdB = 'patch_conflict_b';

  function seedApprovedPatch(patchId: string, newContent: string): string {
    const sampleDiff = createTwoFilesPatch('a/index.js', 'b/index.js', 'old\n', newContent);
    const patch = db.savePatch(tenantId, findingId, sampleDiff, undefined, patchId);
    db.saveValidation(tenantId, patch.id, {
      status: 'passed',
      proof: {
        id: `proof_${patchId}`,
        changeId: 'change_mock_patchid',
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
      executionLogs: 'Validation passed',
      durationMs: 100,
    });
    orchestrator.approvePatch(tenantId, patch.id, userId, patch.diffHash);
    return patch.diffHash;
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'patchbay-patchid-conflict-'));
    db = new PatchversionDatabase(tmpDir);
    prCreateCount = 0;
    failNextPrCreate = false;

    mockTransport = new OfflineMockTransport();

    mockTransport.get('/repos/acme-org/payment-service/pulls', async () => {
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    mockTransport.get('/repos/acme-org/payment-service/commits/main', async () => {
      return new Response(
        JSON.stringify({ sha: 'base_sha_patchid_main' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    mockTransport.post('/repos/acme-org/payment-service/git/refs', async () => {
      return new Response(
        JSON.stringify({ ref: 'refs/heads/patchversion/mockpay-2.0.0' }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      );
    });

    mockTransport.get('/repos/acme-org/payment-service/contents/index.js', async () => {
      return new Response(
        JSON.stringify({
          content: Buffer.from('old\n', 'utf8').toString('base64'),
          encoding: 'base64',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    mockTransport.get('/repos/acme-org/payment-service/git/commits/base_sha_patchid_main', async () => {
      return new Response(
        JSON.stringify({
          sha: 'base_sha_patchid_main',
          tree: { sha: 'base_tree_sha_patchid' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    mockTransport.post('/repos/acme-org/payment-service/git/blobs', async () => {
      return new Response(JSON.stringify({ sha: 'blob_sha_patchid' }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    mockTransport.post('/repos/acme-org/payment-service/git/trees', async () => {
      return new Response(JSON.stringify({ sha: 'tree_sha_patchid' }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    mockTransport.post('/repos/acme-org/payment-service/git/commits', async () => {
      return new Response(JSON.stringify({ sha: 'commit_sha_patchid' }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    mockTransport.patch(
      '/repos/acme-org/payment-service/git/refs/heads/patchversion/mockpay-2.0.0',
      async () => {
        return new Response(
          JSON.stringify({ ref: 'refs/heads/patchversion/mockpay-2.0.0' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    );

    mockTransport.post('/repos/acme-org/payment-service/pulls', async () => {
      if (failNextPrCreate) {
        failNextPrCreate = false;
        return new Response(JSON.stringify({ message: 'simulated github failure' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      prCreateCount += 1;
      const number = 600 + prCreateCount;
      return new Response(
        JSON.stringify({
          number,
          url: `https://api.github.com/repos/acme-org/payment-service/pulls/${number}`,
          html_url: `https://github.com/acme-org/payment-service/pull/${number}`,
          head: { sha: 'commit_sha_patchid', ref: 'patchversion/mockpay-2.0.0' },
          title: 'fix(mockpay): upgrade to 2.0.0',
          body: 'Automated fix',
          state: 'open',
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      );
    });

    github = new GitHubClient(null, mockTransport);
    orchestrator = new WorkflowOrchestrator(db, github);

    db.createTenant('PatchId Conflict Tenant', tenantId);
    db.createUser(tenantId, 'patchid@example.com', 'owner', 'patchid-user', undefined, userId);

    const inst = db.saveInstallation(tenantId, 77777, 'acme-org');
    db.saveRepository(tenantId, inst.id, {
      id: repoId,
      githubRepoId: 88001,
      fullName: 'acme-org/payment-service',
      owner: 'acme-org',
      name: 'payment-service',
      defaultBranch: 'main',
      isPrivate: false,
      isDemo: true,
    });

    const change = {
      id: 'change_mock_patchid',
      packageName: 'mockpay',
      ecosystem: 'npm' as const,
      fromVersion: '1.0.0',
      toVersion: '2.0.0',
      detectedAt: new Date().toISOString(),
      source: 'registry' as const,
      sourceUrl: 'https://example.com/mockpay',
      rawNotes: 'Breaking API change',
      classification: {
        isBreaking: true,
        confidence: 1.0,
        affectedExports: ['charges.create'],
        reason: 'Breaking API change',
      },
      severity: 'breaking' as const,
    };

    db.saveFinding(tenantId, repoId, {
      id: findingId,
      packageName: 'mockpay',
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

    seedApprovedPatch(patchIdA, 'new-a\n');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('same-patch idempotency: second deliver returns the same PR without creating another', async () => {
    const first = await orchestrator.deliverPullRequest(tenantId, patchIdA, userId);
    const second = await orchestrator.deliverPullRequest(tenantId, patchIdA, userId);

    expect(second.id).toBe(first.id);
    expect(second.patchId).toBe(patchIdA);
    expect(second.githubPrNumber).toBe(first.githubPrNumber);
    expect(prCreateCount).toBe(1);
  });

  test('different-patch conflict: sibling patch throws PatchPrConflictError and does not return sibling PR', async () => {
    const deliveredA = await orchestrator.deliverPullRequest(tenantId, patchIdA, userId);
    seedApprovedPatch(patchIdB, 'new-b\n');

    let caught: unknown;
    try {
      await orchestrator.deliverPullRequest(tenantId, patchIdB, userId);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(PatchPrConflictError);
    const conflict = caught as PatchPrConflictError;
    expect(conflict.code).toBe('PATCH_PR_CONFLICT');
    expect(conflict.statusCode).toBe(409);
    expect(conflict.existingPatchId).toBe(patchIdA);
    expect(conflict.requestedPatchId).toBe(patchIdB);
    expect(conflict.findingId).toBe(findingId);
    expect(conflict.existingPullRequestId).toBe(deliveredA.id);
    expect(prCreateCount).toBe(1);
  });

  test('concurrent same-patch delivery: one succeeds, other rejects in-progress or returns same PR', async () => {
    const results = await Promise.allSettled([
      orchestrator.deliverPullRequest(tenantId, patchIdA, userId),
      orchestrator.deliverPullRequest(tenantId, patchIdA, userId),
    ]);

    const fulfilled = results.filter(r => r.status === 'fulfilled');
    const rejected = results.filter(r => r.status === 'rejected');

    expect(fulfilled.length).toBeGreaterThanOrEqual(1);
    expect(fulfilled.length + rejected.length).toBe(2);

    if (fulfilled.length === 1) {
      expect(rejected.length).toBe(1);
      if (rejected[0].status === 'rejected') {
        expect(String(rejected[0].reason?.message ?? rejected[0].reason)).toMatch(
          /already in progress/i,
        );
      }
    } else {
      // Both fulfilled only if second saw the saved PR (same patchId) after race.
      const a = (fulfilled[0] as PromiseFulfilledResult<{ id: string }>).value;
      const b = (fulfilled[1] as PromiseFulfilledResult<{ id: string }>).value;
      expect(a.id).toBe(b.id);
    }

    const pr = await orchestrator.deliverPullRequest(tenantId, patchIdA, userId);
    expect(pr.patchId).toBe(patchIdA);
    expect(prCreateCount).toBe(1);
  });

  test('concurrent different-patch delivery from empty state: exactly one PR; loser never gets sibling success', async () => {
    seedApprovedPatch(patchIdB, 'new-b\n');
    expect(db.getPullRequestByFinding(tenantId, findingId)).toBeNull();

    const results = await Promise.allSettled([
      orchestrator.deliverPullRequest(tenantId, patchIdA, userId),
      orchestrator.deliverPullRequest(tenantId, patchIdB, userId),
    ]);

    const fulfilled = results.filter(r => r.status === 'fulfilled');
    const rejected = results.filter(r => r.status === 'rejected');

    expect(fulfilled.length).toBe(1);
    expect(rejected.length).toBe(1);

    if (fulfilled[0].status !== 'fulfilled') {
      throw new Error('expected one fulfilled delivery');
    }
    const winner = fulfilled[0].value;
    expect([patchIdA, patchIdB]).toContain(winner.patchId);

    if (rejected[0].status === 'rejected') {
      const reason = rejected[0].reason;
      const isConflict = reason instanceof PatchPrConflictError;
      const msg = String((reason as { message?: string })?.message ?? reason);
      const isFindingInFlight = /already in progress for finding/i.test(msg);
      const isPatchInFlight = /already in progress for patch/i.test(msg);
      expect(isConflict || isFindingInFlight || isPatchInFlight).toBe(true);
      if (isConflict) {
        const conflict = reason as PatchPrConflictError;
        expect(conflict.code).toBe('PATCH_PR_CONFLICT');
        expect(conflict.existingPatchId).toBe(winner.patchId);
        expect(conflict.requestedPatchId).not.toBe(winner.patchId);
      }
    }

    const persisted = db.getPullRequestByFinding(tenantId, findingId);
    expect(persisted).not.toBeNull();
    expect(persisted?.id).toBe(winner.id);
    expect(persisted?.patchId).toBe(winner.patchId);

    // Sibling retry must conflict (never return the winner as success for the other patch).
    const loserPatchId = winner.patchId === patchIdA ? patchIdB : patchIdA;
    await expect(orchestrator.deliverPullRequest(tenantId, loserPatchId, userId)).rejects.toBeInstanceOf(
      PatchPrConflictError,
    );
    expect(prCreateCount).toBe(1);
  });

  test('ambiguous GitHub create failure releases claim but refuses blind PR retry', async () => {
    failNextPrCreate = true;

    await expect(orchestrator.deliverPullRequest(tenantId, patchIdA, userId)).rejects.toThrow();

    const claimAfterFail = db.getDeliveryClaim(tenantId, patchIdA);
    expect(claimAfterFail).not.toBeNull();
    expect(claimAfterFail?.status).toBe('released');

    const op = db.getDeliveryOperation?.(tenantId, patchIdA);
    expect(op?.status).toBe('failed_needs_reconcile');
    expect(op?.githubRequestPhase).toBe('creating_pr');

    // S5.2: 5xx/timeouts after create POST are ambiguous — no blind second create (S5.4).
    await expect(orchestrator.deliverPullRequest(tenantId, patchIdA, userId)).rejects.toThrow(
      /awaiting reconciliation after an ambiguous GitHub create|refusing blind PR creation retry/i,
    );
    expect(prCreateCount).toBe(0);
  });
});
