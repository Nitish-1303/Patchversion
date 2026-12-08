import fs from 'fs';
import path from 'path';
import os from 'os';
import { createTwoFilesPatch } from 'diff';
import { PatchversionDatabase } from '../src/db/database';
import { QuotaExceededError, startOfUtcMonth } from '../src/billing/quota';
import {
  DeliveryReservationInvariantError,
  PatchPrConflictError,
} from '../src';

/**
 * Single-process JSON coverage for S3 claim/quota behavior.
 * Multi-connection PostgreSQL cases live in claim-delivery-postgres.concurrency.test.ts
 * (skipped unless a disposable local DATABASE_URL is set).
 */
describe('claimDelivery finding exclusivity + quota reservation (JSON)', () => {
  let tmpDir: string;
  let db: PatchversionDatabase;

  const tenantId = 'ten_claim_conc';
  const userId = 'usr_claim_conc';
  const repoId = 'repo_claim_conc';
  const findingId = 'finding_claim_conc';
  const findingIdB = 'finding_claim_conc_b';
  const patchA = 'patch_claim_a';
  const patchB = 'patch_claim_b';
  const patchC = 'patch_claim_c';

  function seedFinding(id: string, packageName: string) {
    const change = {
      id: `change_${id}`,
      packageName,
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
      id,
      packageName,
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
  }

  function seedPatch(finding: string, patchId: string, content: string) {
    const diff = createTwoFilesPatch('a/index.js', 'b/index.js', 'old\n', content);
    return db.savePatch(tenantId, finding, diff, undefined, patchId);
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claim-conc-'));
    db = new PatchversionDatabase(tmpDir);
    db.createTenant('Claim Conc', tenantId);
    db.updateTenantPlan(tenantId, 'developer');
    db.createUser(tenantId, 'c@example.com', 'owner', 'c-user', undefined, userId);
    const inst = db.saveInstallation(tenantId, 1, 'acme');
    db.saveRepository(tenantId, inst.id, {
      id: repoId,
      githubRepoId: 1,
      fullName: 'acme/app',
      owner: 'acme',
      name: 'app',
      defaultBranch: 'main',
      isPrivate: false,
      isDemo: true,
    });
    seedFinding(findingId, 'pkg-a');
    seedFinding(findingIdB, 'pkg-b');
    seedPatch(findingId, patchA, 'a\n');
    seedPatch(findingId, patchB, 'b\n');
    seedPatch(findingIdB, patchC, 'c\n');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('two different patches for one finding: only one claim succeeds', () => {
    expect(db.claimDelivery(tenantId, patchA, 'w1')).toBe(true);
    expect(db.claimDelivery(tenantId, patchB, 'w2')).toBe(false);
    const claimA = db.getDeliveryClaim(tenantId, patchA);
    expect(claimA?.status).toBe('active');
    expect(claimA?.findingId).toBe(findingId);
  });

  test('expired active claim for finding is recovered so sibling can claim', () => {
    expect(db.claimDelivery(tenantId, patchA, 'w1', 120)).toBe(true);
    const raw = (
      db as unknown as {
        data: { deliveryClaims: Record<string, { status: string; expiresAt: string }> };
      }
    ).data;
    raw.deliveryClaims[patchA].status = 'active';
    raw.deliveryClaims[patchA].expiresAt = new Date(Date.now() - 60_000).toISOString();

    expect(db.claimDelivery(tenantId, patchB, 'w2')).toBe(true);
    expect(db.getDeliveryClaim(tenantId, patchA)?.status).toBe('released');
    expect(db.getDeliveryClaim(tenantId, patchB)?.status).toBe('active');
  });

  test('developer plan: second finding cannot reserve when first holds reservation', () => {
    expect(db.claimDelivery(tenantId, patchA, 'w1')).toBe(true);
    expect(() => db.claimDelivery(tenantId, patchC, 'w2')).toThrow(QuotaExceededError);
  });

  test('failed delivery releases claim and reservation so retry can succeed', () => {
    expect(db.claimDelivery(tenantId, patchA, 'w1')).toBe(true);
    db.releaseDeliveryClaim(tenantId, patchA, 'released', 'w1');
    expect(db.getDeliveryClaim(tenantId, patchA)?.status).toBe('released');
    // After release, another finding can claim under developer quota
    expect(db.claimDelivery(tenantId, patchC, 'w2')).toBe(true);
  });

  test('same-patch idempotency: existing PR means claim returns false without extra quota', () => {
    const patch = db.getPatch(tenantId, patchA)!;
    const diff = patch.diffContent;
    db.saveValidation(tenantId, patchA, {
      status: 'passed',
      proof: {
        id: 'proof_1',
        changeId: 'change_finding_claim_conc',
        repoId,
        baselineResult: { passed: 1, failed: 0, total: 1, output: 'ok', exitCode: 0 },
        redResult: { passed: 0, failed: 1, total: 1, output: 'fail', exitCode: 1 },
        greenResult: { passed: 1, failed: 0, total: 1, output: 'ok', exitCode: 0 },
        fixDiff: diff,
        fixedFiles: ['index.js'],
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
    const approval = db.approvePatch(tenantId, patchA, userId, patch.diffHash);
    db.savePullRequest(tenantId, {
      repositoryId: repoId,
      findingId,
      patchId: patchA,
      approvalId: approval.id,
      githubPrNumber: 1,
      githubPrUrl: 'https://example.com/pr/1',
      branchName: 'patchversion/pkg-a-2.0.0',
      commitSha: 'sha1',
      isDraft: true,
      // Simulation PRs do not consume developer monthly quota.
      isSimulation: true,
    });

    expect(db.claimDelivery(tenantId, patchA, 'w1')).toBe(false);
    // Quota still available for other finding because no reservation was consumed by false claim
    expect(db.claimDelivery(tenantId, patchC, 'w2')).toBe(true);
  });

  test('transaction-style rollback: quota throw leaves no claim', () => {
    expect(db.claimDelivery(tenantId, patchA, 'w1')).toBe(true);
    try {
      db.claimDelivery(tenantId, patchC, 'w2');
    } catch {
      // expected
    }
    expect(db.getDeliveryClaim(tenantId, patchC)).toBeNull();
  });
});

describe('savePullRequest Batch 1 reservation integrity & mutation ordering (JSON)', () => {
  let tmpDir: string;
  let db: PatchversionDatabase;

  const tenantId = 'ten_b1_json';
  const userId = 'usr_b1_json';
  const repoId = 'repo_b1_json';
  const findingId = 'finding_b1_json';
  const findingIdB = 'finding_b1_json_b';
  const patchA = 'patch_b1_a';
  const patchB = 'patch_b1_b';
  const patchC = 'patch_b1_c';

  type RawJsonAccess = {
    data: {
      prQuotaReservations?: Record<
        string,
        {
          id: string;
          tenantId: string;
          patchId: string;
          periodStart: string;
          status: 'reserved' | 'committed' | 'released';
          workerId: string;
          createdAt: string;
          expiresAt: string;
          committedAt?: string;
        }
      >;
      deliveryOperations?: Record<
        string,
        {
          id: string;
          tenantId: string;
          findingId: string;
          patchId: string;
          reservationId?: string;
          periodStart?: string;
        }
      >;
    };
    save: () => void;
  };

  function utcMonthOffsetIso(monthsDelta: number): string {
    const base = startOfUtcMonth();
    return new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth() + monthsDelta, 1, 0, 0, 0, 0)).toISOString();
  }

  function seedFinding(tId: string, rId: string, id: string, packageName: string) {
    const change = {
      id: `change_${id}`,
      packageName,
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
    db.saveFinding(tId, rId, {
      id,
      packageName,
      fromVersion: '1.0.0',
      toVersion: '2.0.0',
      isBreaking: true,
      changeRecord: change,
      impactAnalysis: {
        changeId: change.id,
        repoId: rId,
        affectedCallSites: [],
        unaffectedCallSites: [],
        coveragePercent: 100,
        analyzedAt: new Date().toISOString(),
      },
      status: 'validated',
    });
  }

  function prepareApprovedPatch(tId: string, rId: string, uId: string, pId: string) {
    const patch = db.getPatch(tId, pId)!;
    db.saveValidation(tId, pId, {
      status: 'passed',
      proof: {
        id: `proof_${pId}`,
        changeId: `change_${patch.findingId}`,
        repoId: rId,
        baselineResult: { passed: 1, failed: 0, total: 1, output: 'ok', exitCode: 0 },
        redResult: { passed: 0, failed: 1, total: 1, output: 'fail', exitCode: 1 },
        greenResult: { passed: 1, failed: 0, total: 1, output: 'ok', exitCode: 0 },
        fixDiff: patch.diffContent,
        fixedFiles: ['index.js'],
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
    return db.approvePatch(tId, pId, uId, patch.diffHash);
  }

  function putReservation(input: {
    id: string;
    tenantId: string;
    patchId: string;
    periodStart: string;
    status?: 'reserved' | 'committed' | 'released';
    committedAt?: string;
  }) {
    const raw = db as unknown as RawJsonAccess;
    if (!raw.data.prQuotaReservations) raw.data.prQuotaReservations = {};
    raw.data.prQuotaReservations[`${input.patchId}:${input.periodStart}`] = {
      id: input.id,
      tenantId: input.tenantId,
      patchId: input.patchId,
      periodStart: input.periodStart,
      status: input.status ?? 'reserved',
      workerId: 'w-seed',
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 180_000).toISOString(),
      committedAt: input.committedAt,
    };
    raw.save();
  }

  function getReservationById(targetDb: PatchversionDatabase, id: string) {
    const raw = targetDb as unknown as RawJsonAccess;
    return Object.values(raw.data.prQuotaReservations ?? {}).find(r => r.id === id) ?? null;
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b1-savepr-json-'));
    db = new PatchversionDatabase(tmpDir);
    db.createTenant('B1 JSON', tenantId);
    db.updateTenantPlan(tenantId, 'developer');
    db.createUser(tenantId, 'b1@example.com', 'owner', 'b1-user', undefined, userId);
    const inst = db.saveInstallation(tenantId, 11, 'acme');
    db.saveRepository(tenantId, inst.id, {
      id: repoId,
      githubRepoId: 111,
      fullName: 'acme/app',
      owner: 'acme',
      name: 'app',
      defaultBranch: 'main',
      isPrivate: false,
      isDemo: true,
    });
    seedFinding(tenantId, repoId, findingId, 'pkg-a');
    seedFinding(tenantId, repoId, findingIdB, 'pkg-b');
    db.savePatch(tenantId, findingId, createTwoFilesPatch('a/index.js', 'b/index.js', 'old\n', 'a\n'), undefined, patchA);
    db.savePatch(tenantId, findingId, createTwoFilesPatch('a/index.js', 'b/index.js', 'old\n', 'b\n'), undefined, patchB);
    db.savePatch(tenantId, findingIdB, createTwoFilesPatch('a/index.js', 'b/index.js', 'old\n', 'c\n'), undefined, patchC);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('missing non-null reservation reference with valid current-month fallback fails closed with zero mutations', () => {
    const approval = prepareApprovedPatch(tenantId, repoId, userId, patchA);
    const currentPeriod = utcMonthOffsetIso(0);
    putReservation({
      id: 'qres_valid_fallback',
      tenantId,
      patchId: patchA,
      periodStart: currentPeriod,
      status: 'reserved',
    });

    db.ensureDeliveryOperation({
      tenantId,
      patchId: patchA,
      branchName: 'patchversion/pkg-a-2.0.0',
      reservationId: 'qres_missing_ref',
      periodStart: currentPeriod,
    });

    let caught: unknown;
    try {
      db.savePullRequest(tenantId, {
        repositoryId: repoId,
        findingId,
        patchId: patchA,
        approvalId: approval.id,
        githubPrNumber: 101,
        githubPrUrl: 'https://example.com/pr/101',
        branchName: 'patchversion/pkg-a-2.0.0',
        commitSha: 'sha_101',
        isDraft: true,
        isSimulation: false,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(DeliveryReservationInvariantError);
    expect((caught as DeliveryReservationInvariantError).reason).toBe('missing_reservation');

    // Check both live in-memory instance and fresh disk reload
    for (const checkDb of [db, new PatchversionDatabase(tmpDir)]) {
      expect(checkDb.getPullRequestByFinding(tenantId, findingId)).toBeNull();
      expect(checkDb.listPullRequests(tenantId)).toHaveLength(0);
      expect(checkDb.getFinding(tenantId, findingId)?.status).toBe('validated');
      expect(checkDb.getActiveApproval(tenantId, patchA)?.id).toBe(approval.id);
      const fallbackRow = getReservationById(checkDb, 'qres_valid_fallback');
      expect(fallbackRow?.status).toBe('reserved');
      expect(fallbackRow?.committedAt).toBeUndefined();
    }
  });

  test('tenant mismatch and patch mismatch on reservation_id fail closed with zero mutations', () => {
    const approval = prepareApprovedPatch(tenantId, repoId, userId, patchA);
    const currentPeriod = utcMonthOffsetIso(0);

    // Seed foreign tenant + reservation
    const otherTenantId = 'ten_b1_other';
    db.createTenant('Other Tenant', otherTenantId);
    const otherInst = db.saveInstallation(otherTenantId, 22, 'other');
    db.saveRepository(otherTenantId, otherInst.id, {
      id: 'repo_other',
      githubRepoId: 222,
      fullName: 'other/app',
      owner: 'other',
      name: 'app',
      defaultBranch: 'main',
      isPrivate: false,
      isDemo: true,
    });
    seedFinding(otherTenantId, 'repo_other', 'finding_other', 'pkg-other');
    db.savePatch(
      otherTenantId,
      'finding_other',
      createTwoFilesPatch('a/index.js', 'b/index.js', 'old\n', 'other\n'),
      undefined,
      'patch_other',
    );
    putReservation({
      id: 'qres_foreign_tenant',
      tenantId: otherTenantId,
      patchId: 'patch_other',
      periodStart: currentPeriod,
      status: 'reserved',
    });
    putReservation({
      id: 'qres_sibling_patch',
      tenantId,
      patchId: patchC,
      periodStart: currentPeriod,
      status: 'reserved',
    });
    putReservation({
      id: 'qres_own_current',
      tenantId,
      patchId: patchA,
      periodStart: currentPeriod,
      status: 'reserved',
    });

    // 1. Tenant mismatch
    db.ensureDeliveryOperation({
      tenantId,
      patchId: patchA,
      branchName: 'patchversion/pkg-a-2.0.0',
      reservationId: 'qres_foreign_tenant',
      periodStart: currentPeriod,
    });

    let tenantErr: unknown;
    try {
      db.savePullRequest(tenantId, {
        repositoryId: repoId,
        findingId,
        patchId: patchA,
        approvalId: approval.id,
        githubPrNumber: 102,
        githubPrUrl: 'https://example.com/pr/102',
        branchName: 'patchversion/pkg-a-2.0.0',
        commitSha: 'sha_102',
      });
    } catch (err) {
      tenantErr = err;
    }

    expect(tenantErr).toBeInstanceOf(DeliveryReservationInvariantError);
    expect((tenantErr as DeliveryReservationInvariantError).reason).toBe('tenant_mismatch');

    for (const checkDb of [db, new PatchversionDatabase(tmpDir)]) {
      expect(checkDb.getPullRequestByFinding(tenantId, findingId)).toBeNull();
      expect(checkDb.listPullRequests(tenantId)).toHaveLength(0);
      expect(checkDb.getFinding(tenantId, findingId)?.status).toBe('validated');
      expect(checkDb.getActiveApproval(tenantId, patchA)?.id).toBe(approval.id);
      expect(getReservationById(checkDb, 'qres_foreign_tenant')?.status).toBe('reserved');
      expect(getReservationById(checkDb, 'qres_own_current')?.status).toBe('reserved');
    }

    // 2. Patch mismatch (same tenant, different patch)
    const raw = db as unknown as RawJsonAccess;
    raw.data.deliveryOperations![patchA].reservationId = 'qres_sibling_patch';
    raw.save();

    let patchErr: unknown;
    try {
      db.savePullRequest(tenantId, {
        repositoryId: repoId,
        findingId,
        patchId: patchA,
        approvalId: approval.id,
        githubPrNumber: 103,
        githubPrUrl: 'https://example.com/pr/103',
        branchName: 'patchversion/pkg-a-2.0.0',
        commitSha: 'sha_103',
      });
    } catch (err) {
      patchErr = err;
    }

    expect(patchErr).toBeInstanceOf(DeliveryReservationInvariantError);
    expect((patchErr as DeliveryReservationInvariantError).reason).toBe('patch_mismatch');

    for (const checkDb of [db, new PatchversionDatabase(tmpDir)]) {
      expect(checkDb.getPullRequestByFinding(tenantId, findingId)).toBeNull();
      expect(checkDb.getFinding(tenantId, findingId)?.status).toBe('validated');
      expect(checkDb.getActiveApproval(tenantId, patchA)?.id).toBe(approval.id);
      expect(getReservationById(checkDb, 'qres_sibling_patch')?.status).toBe('reserved');
      expect(getReservationById(checkDb, 'qres_own_current')?.status).toBe('reserved');
    }
  });

  test('idempotent retries preserve committed_at on existing PR and already-committed exact reservation', () => {
    const approvalA = prepareApprovedPatch(tenantId, repoId, userId, patchA);
    const currentPeriod = utcMonthOffsetIso(0);
    const prevPeriod = utcMonthOffsetIso(-1);
    const fixedCommittedAt = '2026-10-15T08:30:00.000Z';

    // Part A: No PR yet, exact reservation already committed -> preserves committedAt and leaves unrelated reserved
    putReservation({
      id: 'qres_already_committed',
      tenantId,
      patchId: patchA,
      periodStart: currentPeriod,
      status: 'committed',
      committedAt: fixedCommittedAt,
    });
    putReservation({
      id: 'qres_unrelated_c',
      tenantId,
      patchId: patchC,
      periodStart: currentPeriod,
      status: 'reserved',
    });
    putReservation({
      id: 'qres_unrelated_prev',
      tenantId,
      patchId: patchA,
      periodStart: prevPeriod,
      status: 'reserved',
    });

    db.ensureDeliveryOperation({
      tenantId,
      patchId: patchA,
      branchName: 'patchversion/pkg-a-2.0.0',
      reservationId: 'qres_already_committed',
      periodStart: currentPeriod,
    });

    const firstPr = db.savePullRequest(tenantId, {
      repositoryId: repoId,
      findingId,
      patchId: patchA,
      approvalId: approvalA.id,
      githubPrNumber: 201,
      githubPrUrl: 'https://example.com/pr/201',
      branchName: 'patchversion/pkg-a-2.0.0',
      commitSha: 'sha_201',
    });

    expect(getReservationById(db, 'qres_already_committed')?.status).toBe('committed');
    expect(getReservationById(db, 'qres_already_committed')?.committedAt).toBe(fixedCommittedAt);
    expect(getReservationById(db, 'qres_unrelated_c')?.status).toBe('reserved');
    expect(getReservationById(db, 'qres_unrelated_prev')?.status).toBe('reserved');

    // Part B: Existing PR retry -> returns existing PR and preserves committedAt
    const secondPr = db.savePullRequest(tenantId, {
      repositoryId: repoId,
      findingId,
      patchId: patchA,
      approvalId: approvalA.id,
      githubPrNumber: 201,
      githubPrUrl: 'https://example.com/pr/201',
      branchName: 'patchversion/pkg-a-2.0.0',
      commitSha: 'sha_201',
    });

    expect(secondPr.id).toBe(firstPr.id);
    expect(getReservationById(db, 'qres_already_committed')?.committedAt).toBe(fixedCommittedAt);
  });

  test('missing-operation and NULL-reference fallbacks commit only current UTC month for target patch', () => {
    const currentPeriod = utcMonthOffsetIso(0);
    const prevPeriod = utcMonthOffsetIso(-1);

    // Case 1: Missing delivery_operations row (patchA)
    const approvalA = prepareApprovedPatch(tenantId, repoId, userId, patchA);
    putReservation({ id: 'qres_a_cur', tenantId, patchId: patchA, periodStart: currentPeriod });
    putReservation({ id: 'qres_a_prev', tenantId, patchId: patchA, periodStart: prevPeriod });
    putReservation({ id: 'qres_b_cur', tenantId, patchId: patchB, periodStart: currentPeriod });

    db.savePullRequest(tenantId, {
      repositoryId: repoId,
      findingId,
      patchId: patchA,
      approvalId: approvalA.id,
      githubPrNumber: 301,
      githubPrUrl: 'https://example.com/pr/301',
      branchName: 'patchversion/pkg-a-2.0.0',
      commitSha: 'sha_301',
    });

    expect(getReservationById(db, 'qres_a_cur')?.status).toBe('committed');
    expect(getReservationById(db, 'qres_a_prev')?.status).toBe('reserved');
    expect(getReservationById(db, 'qres_b_cur')?.status).toBe('reserved');

    // Case 2: Operation exists with NULL/undefined reservationId (patchC on findingIdB)
    const approvalC = prepareApprovedPatch(tenantId, repoId, userId, patchC);
    db.ensureDeliveryOperation({
      tenantId,
      patchId: patchC,
      branchName: 'patchversion/pkg-b-2.0.0',
    });
    expect(db.getDeliveryOperation(tenantId, patchC)?.reservationId).toBeUndefined();

    putReservation({ id: 'qres_c_cur', tenantId, patchId: patchC, periodStart: currentPeriod });
    putReservation({ id: 'qres_c_prev', tenantId, patchId: patchC, periodStart: prevPeriod });

    db.savePullRequest(tenantId, {
      repositoryId: repoId,
      findingId: findingIdB,
      patchId: patchC,
      approvalId: approvalC.id,
      githubPrNumber: 302,
      githubPrUrl: 'https://example.com/pr/302',
      branchName: 'patchversion/pkg-b-2.0.0',
      commitSha: 'sha_302',
    });

    expect(getReservationById(db, 'qres_c_cur')?.status).toBe('committed');
    expect(getReservationById(db, 'qres_c_prev')?.status).toBe('reserved');
  });

  test('single delivery crossing UTC month boundary and cross-month retry commit exact + current retry only', () => {
    const currentPeriod = utcMonthOffsetIso(0);
    const prevPeriod = utcMonthOffsetIso(-1);
    const twoMonthsAgo = utcMonthOffsetIso(-2);

    // Case 1: Single delivery crossing month boundary (patchA linked to prevPeriod, no current-month row)
    const approvalA = prepareApprovedPatch(tenantId, repoId, userId, patchA);
    putReservation({ id: 'qres_a_m1', tenantId, patchId: patchA, periodStart: prevPeriod });
    putReservation({ id: 'qres_a_m2', tenantId, patchId: patchA, periodStart: twoMonthsAgo });
    db.ensureDeliveryOperation({
      tenantId,
      patchId: patchA,
      branchName: 'patchversion/pkg-a-2.0.0',
      reservationId: 'qres_a_m1',
      periodStart: prevPeriod,
    });

    db.savePullRequest(tenantId, {
      repositoryId: repoId,
      findingId,
      patchId: patchA,
      approvalId: approvalA.id,
      githubPrNumber: 401,
      githubPrUrl: 'https://example.com/pr/401',
      branchName: 'patchversion/pkg-a-2.0.0',
      commitSha: 'sha_401',
    });

    expect(getReservationById(db, 'qres_a_m1')?.status).toBe('committed');
    expect(getReservationById(db, 'qres_a_m2')?.status).toBe('reserved');

    // Case 2: Cross-month retry (patchC linked to prevPeriod + valid current-month retry row + older M-2 row)
    const approvalC = prepareApprovedPatch(tenantId, repoId, userId, patchC);
    putReservation({ id: 'qres_c_m1', tenantId, patchId: patchC, periodStart: prevPeriod });
    putReservation({ id: 'qres_c_cur_retry', tenantId, patchId: patchC, periodStart: currentPeriod });
    putReservation({ id: 'qres_c_m2', tenantId, patchId: patchC, periodStart: twoMonthsAgo });
    putReservation({ id: 'qres_b_cur_untouched', tenantId, patchId: patchB, periodStart: currentPeriod });
    db.ensureDeliveryOperation({
      tenantId,
      patchId: patchC,
      branchName: 'patchversion/pkg-b-2.0.0',
      reservationId: 'qres_c_m1',
      periodStart: prevPeriod,
    });

    db.savePullRequest(tenantId, {
      repositoryId: repoId,
      findingId: findingIdB,
      patchId: patchC,
      approvalId: approvalC.id,
      githubPrNumber: 402,
      githubPrUrl: 'https://example.com/pr/402',
      branchName: 'patchversion/pkg-b-2.0.0',
      commitSha: 'sha_402',
    });

    expect(getReservationById(db, 'qres_c_m1')?.status).toBe('committed');
    expect(getReservationById(db, 'qres_c_cur_retry')?.status).toBe('committed');
    expect(getReservationById(db, 'qres_c_m2')?.status).toBe('reserved');
    expect(getReservationById(db, 'qres_b_cur_untouched')?.status).toBe('reserved');
  });

  test('operation_ownership_mismatch fails closed with zero in-memory or disk mutations', () => {
    const approval = prepareApprovedPatch(tenantId, repoId, userId, patchA);
    const currentPeriod = utcMonthOffsetIso(0);

    putReservation({
      id: 'qres_op_mismatch_cur',
      tenantId,
      patchId: patchA,
      periodStart: currentPeriod,
      status: 'reserved',
    });

    db.ensureDeliveryOperation({
      tenantId,
      patchId: patchA,
      branchName: 'patchversion/pkg-a-2.0.0',
      reservationId: 'qres_op_mismatch_cur',
      periodStart: currentPeriod,
    });

    // Corrupt operation findingId so ownership no longer matches patchA's findingId.
    const raw = db as unknown as RawJsonAccess;
    raw.data.deliveryOperations![patchA].findingId = findingIdB;
    raw.save();

    let caught: unknown;
    try {
      db.savePullRequest(tenantId, {
        repositoryId: repoId,
        findingId,
        patchId: patchA,
        approvalId: approval.id,
        githubPrNumber: 405,
        githubPrUrl: 'https://example.com/pr/405',
        branchName: 'patchversion/pkg-a-2.0.0',
        commitSha: 'sha_405',
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(DeliveryReservationInvariantError);
    expect((caught as DeliveryReservationInvariantError).reason).toBe('operation_ownership_mismatch');

    for (const checkDb of [db, new PatchversionDatabase(tmpDir)]) {
      expect(checkDb.getPullRequestByFinding(tenantId, findingId)).toBeNull();
      expect(checkDb.listPullRequests(tenantId)).toHaveLength(0);
      expect(checkDb.getFinding(tenantId, findingId)?.status).toBe('validated');
      expect(checkDb.getActiveApproval(tenantId, patchA)?.id).toBe(approval.id);
      const resRow = getReservationById(checkDb, 'qres_op_mismatch_cur');
      expect(resRow?.status).toBe('reserved');
      expect(resRow?.committedAt).toBeUndefined();
    }
  });

  test('same-month released exact reservation remains released after savePullRequest', () => {
    const approvalA = prepareApprovedPatch(tenantId, repoId, userId, patchA);
    const currentPeriod = utcMonthOffsetIso(0);

    putReservation({
      id: 'qres_same_month_released',
      tenantId,
      patchId: patchA,
      periodStart: currentPeriod,
      status: 'released',
    });
    putReservation({
      id: 'qres_same_month_unrelated',
      tenantId,
      patchId: patchC,
      periodStart: currentPeriod,
      status: 'reserved',
    });

    db.ensureDeliveryOperation({
      tenantId,
      patchId: patchA,
      branchName: 'patchversion/pkg-a-2.0.0',
      reservationId: 'qres_same_month_released',
      periodStart: currentPeriod,
    });

    const pr = db.savePullRequest(tenantId, {
      repositoryId: repoId,
      findingId,
      patchId: patchA,
      approvalId: approvalA.id,
      githubPrNumber: 406,
      githubPrUrl: 'https://example.com/pr/406',
      branchName: 'patchversion/pkg-a-2.0.0',
      commitSha: 'sha_406',
    });

    expect(pr.patchId).toBe(patchA);
    for (const checkDb of [db, new PatchversionDatabase(tmpDir)]) {
      expect(checkDb.getPullRequestByFinding(tenantId, findingId)?.id).toBe(pr.id);
      const releasedRow = getReservationById(checkDb, 'qres_same_month_released');
      expect(releasedRow?.status).toBe('released');
      expect(releasedRow?.committedAt).toBeUndefined();
      expect(getReservationById(checkDb, 'qres_same_month_unrelated')?.status).toBe('reserved');
    }
  });

  test('previous-month released exact reservation stays released while current-month reserved retry is committed', () => {
    const approvalC = prepareApprovedPatch(tenantId, repoId, userId, patchC);
    const currentPeriod = utcMonthOffsetIso(0);
    const prevPeriod = utcMonthOffsetIso(-1);
    const twoMonthsAgo = utcMonthOffsetIso(-2);

    putReservation({
      id: 'qres_prev_released',
      tenantId,
      patchId: patchC,
      periodStart: prevPeriod,
      status: 'released',
    });
    putReservation({
      id: 'qres_cur_retry_after_release',
      tenantId,
      patchId: patchC,
      periodStart: currentPeriod,
      status: 'reserved',
    });
    putReservation({
      id: 'qres_older_m2_untouched',
      tenantId,
      patchId: patchC,
      periodStart: twoMonthsAgo,
      status: 'reserved',
    });
    putReservation({
      id: 'qres_other_patch_cur',
      tenantId,
      patchId: patchB,
      periodStart: currentPeriod,
      status: 'reserved',
    });

    db.ensureDeliveryOperation({
      tenantId,
      patchId: patchC,
      branchName: 'patchversion/pkg-b-2.0.0',
      reservationId: 'qres_prev_released',
      periodStart: prevPeriod,
    });

    const pr = db.savePullRequest(tenantId, {
      repositoryId: repoId,
      findingId: findingIdB,
      patchId: patchC,
      approvalId: approvalC.id,
      githubPrNumber: 407,
      githubPrUrl: 'https://example.com/pr/407',
      branchName: 'patchversion/pkg-b-2.0.0',
      commitSha: 'sha_407',
    });

    expect(pr.patchId).toBe(patchC);
    for (const checkDb of [db, new PatchversionDatabase(tmpDir)]) {
      expect(checkDb.getPullRequestByFinding(tenantId, findingIdB)?.id).toBe(pr.id);
      const oldRow = getReservationById(checkDb, 'qres_prev_released');
      expect(oldRow?.status).toBe('released');
      expect(oldRow?.committedAt).toBeUndefined();
      const retryRow = getReservationById(checkDb, 'qres_cur_retry_after_release');
      expect(retryRow?.status).toBe('committed');
      expect(retryRow?.committedAt).toBeDefined();
      expect(getReservationById(checkDb, 'qres_older_m2_untouched')?.status).toBe('reserved');
      expect(getReservationById(checkDb, 'qres_other_patch_cur')?.status).toBe('reserved');
    }
  });

  test('sibling patch savePullRequest throws PatchPrConflictError cleanly', () => {
    const approvalA = prepareApprovedPatch(tenantId, repoId, userId, patchA);
    const approvalB = prepareApprovedPatch(tenantId, repoId, userId, patchB);

    db.savePullRequest(tenantId, {
      repositoryId: repoId,
      findingId,
      patchId: patchA,
      approvalId: approvalA.id,
      githubPrNumber: 501,
      githubPrUrl: 'https://example.com/pr/501',
      branchName: 'patchversion/pkg-a-2.0.0',
      commitSha: 'sha_501',
    });

    expect(() =>
      db.savePullRequest(tenantId, {
        repositoryId: repoId,
        findingId,
        patchId: patchB,
        approvalId: approvalB.id,
        githubPrNumber: 502,
        githubPrUrl: 'https://example.com/pr/502',
        branchName: 'patchversion/pkg-a-2.0.0',
        commitSha: 'sha_502',
      }),
    ).toThrow(PatchPrConflictError);
    expect(db.getActiveApproval(tenantId, patchB)?.id).toBe(approvalB.id);
  });
});
