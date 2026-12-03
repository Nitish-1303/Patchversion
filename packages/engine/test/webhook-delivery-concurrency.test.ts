/**
 * Concurrent delivery-id uniqueness, payload-hash conflict, and store lookup.
 * Uses in-memory PatchversionDatabase — no Neon / production credentials.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { PatchversionDatabase } from '../src/db/database';
import {
  encodeGitHubWebhookDeliverySignature,
  hashGitHubWebhookPayload,
  extractGitHubWebhookPayloadHash,
  WEBHOOK_PAYLOAD_HASH_PREFIX,
} from '../src/github/webhook-security';
import { handleGitHubWebhookHttp } from '../src/github/webhook-http-handler';
import { verifyGitHubWebhookSignature } from '../src/github/webhook-verifier';
import { processVerifiedGitHubWebhook } from '../src/github/webhook-processor';

const SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

function sign(raw: Buffer): string {
  return `sha256=${crypto.createHmac('sha256', SECRET).update(raw).digest('hex')}`;
}

describe('webhook delivery store + concurrency (Phase 1B.2)', () => {
  let tmpDir: string;
  let db: PatchversionDatabase;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-wh-conc-'));
    process.env.PATCHVERSION_STATE_DIR = tmpDir;
    db = new PatchversionDatabase(tmpDir);
  });

  afterEach(() => {
    delete process.env.PATCHVERSION_STATE_DIR;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('recordWebhookDelivery uniqueness: second insert returns false', () => {
    const ok1 = db.recordWebhookDelivery('d1', 'ping', 'sig-a');
    const ok2 = db.recordWebhookDelivery('d1', 'ping', 'sig-b');
    expect(ok1).toBe(true);
    expect(ok2).toBe(false);
    const row = db.getWebhookDelivery('d1');
    expect(row?.signature).toBe('sig-a');
  });

  test('getWebhookDelivery returns null for unknown id', () => {
    expect(db.getWebhookDelivery('missing')).toBeNull();
  });

  test('payload-hash helpers round-trip for conflict detection', () => {
    const body = Buffer.from('{"zen":"x"}', 'utf8');
    const hash = hashGitHubWebhookPayload(body);
    const stored = encodeGitHubWebhookDeliverySignature(sign(body), hash);
    expect(stored.startsWith(WEBHOOK_PAYLOAD_HASH_PREFIX)).toBe(true);
    expect(extractGitHubWebhookPayloadHash(stored)).toBe(hash);
    expect(verifyGitHubWebhookSignature(body, sign(body), SECRET).valid).toBe(true);
  });

  test('concurrent duplicate same payload: exactly one accepted processing path', async () => {
    const deliveryId = 'conc-dup-same';
    const rawBody = Buffer.from(JSON.stringify({ zen: 'same' }), 'utf8');
    const signature = sign(rawBody);
    const headers = {
      'x-github-delivery': deliveryId,
      'x-hub-signature-256': signature,
      'x-github-event': 'ping',
    };

    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        handleGitHubWebhookHttp({ rawBody, headers, webhookSecret: SECRET, db }),
      ),
    );

    const accepted = results.filter((r) => r.status === 200 && (r.body as { status?: string }).status === 'accepted');
    const duplicates = results.filter((r) => r.status === 202);
    expect(accepted.length).toBe(1);
    expect(duplicates.length).toBe(7);
    expect(db.getWebhookDelivery(deliveryId)).not.toBeNull();
  });

  test('concurrent same delivery id different payloads: 409 conflict observed', async () => {
    const deliveryId = 'conc-dup-diff';
    const bodyA = Buffer.from(JSON.stringify({ zen: 'a' }), 'utf8');
    const bodyB = Buffer.from(JSON.stringify({ zen: 'b' }), 'utf8');

    const run = (rawBody: Buffer) =>
      handleGitHubWebhookHttp({
        rawBody,
        headers: {
          'x-github-delivery': deliveryId,
          'x-hub-signature-256': sign(rawBody),
          'x-github-event': 'ping',
        },
        webhookSecret: SECRET,
        db,
      });

    // Seed winner first so race has a prior hash; then flood alternate payload.
    const first = await run(bodyA);
    expect(first.status).toBe(200);

    const conflicts = await Promise.all(Array.from({ length: 8 }, () => run(bodyB)));
    expect(conflicts.every((r) => r.status === 409)).toBe(true);
    expect((conflicts[0].body as { code?: string }).code).toBe('WEBHOOK_PAYLOAD_CONFLICT');
  });

  test('legacy row without ph=: different HMAC header → 409 conflict', async () => {
    const deliveryId = 'legacy-no-ph';
    const bodyA = Buffer.from(JSON.stringify({ zen: 'legacy-a' }), 'utf8');
    const bodyB = Buffer.from(JSON.stringify({ zen: 'legacy-b' }), 'utf8');
    // Simulate pre-SoT row that stored only the raw signature header.
    expect(db.recordWebhookDelivery(deliveryId, 'ping', sign(bodyA))).toBe(true);
    expect(db.markWebhookDeliveryProcessed(deliveryId)).toBe(true);

    const conflict = await handleGitHubWebhookHttp({
      rawBody: bodyB,
      headers: {
        'x-github-delivery': deliveryId,
        'x-hub-signature-256': sign(bodyB),
        'x-github-event': 'ping',
      },
      webhookSecret: SECRET,
      db,
    });
    expect(conflict.status).toBe(409);
    expect((conflict.body as { code?: string }).code).toBe('WEBHOOK_PAYLOAD_CONFLICT');

    const same = await handleGitHubWebhookHttp({
      rawBody: bodyA,
      headers: {
        'x-github-delivery': deliveryId,
        'x-hub-signature-256': sign(bodyA),
        'x-github-event': 'ping',
      },
      webhookSecret: SECRET,
      db,
    });
    expect(same.status).toBe(200);
    expect((same.body as { message?: string }).message).toBe('Delivery already processed');
  });

  test('partial failure after record: retry returns already processed (idempotent)', async () => {
    const deliveryId = 'partial-fail-retry';
    const rawBody = Buffer.from(JSON.stringify({ zen: 'retry' }), 'utf8');
    const signature = sign(rawBody);
    const headers = {
      'x-github-delivery': deliveryId,
      'x-hub-signature-256': signature,
      'x-github-event': 'ping',
    };

    const first = await handleGitHubWebhookHttp({
      rawBody,
      headers,
      webhookSecret: SECRET,
      db,
    });
    expect(first.status).toBe(200);
    expect((first.body as { status?: string }).status).toBe('accepted');

    // Simulate GitHub retry after handler crash post-record: must not re-process.
    const retry = await handleGitHubWebhookHttp({
      rawBody,
      headers,
      webhookSecret: SECRET,
      db,
    });
    expect(retry.status).toBe(200);
    expect((retry.body as { message?: string }).message).toBe('Delivery already processed');
  });

  test('failed delivery remains retryable instead of being permanently processed', async () => {
    const deliveryId = 'failed-retry';
    const rawBody = Buffer.from(JSON.stringify({ zen: 'retry-failed' }), 'utf8');
    const headers = {
      'x-github-delivery': deliveryId,
      'x-hub-signature-256': sign(rawBody),
      'x-github-event': 'ping',
    };

    expect(db.recordWebhookDelivery(deliveryId, 'ping', encodeGitHubWebhookDeliverySignature(sign(rawBody), hashGitHubWebhookPayload(rawBody)))).toBe(true);
    expect(db.markWebhookDeliveryFailed(deliveryId)).toBe(true);

    const retry = await handleGitHubWebhookHttp({
      rawBody,
      headers,
      webhookSecret: SECRET,
      db,
    });

    expect(retry.status).toBe(200);
    expect((retry.body as { status?: string }).status).toBe('accepted');
    expect(db.getWebhookDelivery(deliveryId)?.status).toBe('processed');
  });

  test('check_run mutation rejects a sibling repository in the same tenant', async () => {
    const tenant = db.createTenant('Webhook Tenant');
    const inst = db.saveInstallation(tenant.id, 7001, 'acme');
    const repo = db.saveRepository(tenant.id, inst.id, {
      githubRepoId: 700101,
      fullName: 'acme/service',
      owner: 'acme',
      name: 'service',
      defaultBranch: 'main',
      isPrivate: false,
    });
    const finding = db.saveFinding(tenant.id, repo.id, {
      packageName: 'lodash',
      fromVersion: '3.10.1',
      toVersion: '4.17.21',
      isBreaking: true,
      status: 'open',
      changeRecord: {
        id: 'change_webhook_repo',
        packageName: 'lodash',
        ecosystem: 'npm',
        fromVersion: '3.10.1',
        toVersion: '4.17.21',
        detectedAt: new Date().toISOString(),
        source: 'registry',
        sourceUrl: 'https://registry.npmjs.org/lodash',
        rawNotes: 'Breaking lodash change',
        classification: { isBreaking: true, confidence: 1, affectedExports: [], reason: 'breaking' },
        severity: 'breaking',
      },
      impactAnalysis: {
        changeId: 'change_webhook_repo',
        repoId: repo.id,
        affectedCallSites: [],
        unaffectedCallSites: [],
        potentialCallSites: [],
        coveragePercent: 100,
        analyzedAt: new Date().toISOString(),
      },
    });
    const patch = db.savePatch(tenant.id, finding.id, '--- a/src/index.js\n+++ b/src/index.js');
    db.saveValidation(tenant.id, patch.id, {
      status: 'passed',
      executionLogs: 'fixture validation passed',
      durationMs: 10,
    });
    const user = db.createUser(tenant.id, 'reviewer@example.com');
    const approval = db.approvePatch(tenant.id, patch.id, user.id, patch.diffHash);
    db.savePullRequest(tenant.id, {
      repositoryId: repo.id,
      findingId: finding.id,
      patchId: patch.id,
      approvalId: approval.id,
      githubPrNumber: 42,
      githubPrUrl: 'https://github.com/acme/service/pull/42',
      branchName: 'patchversion/lodash',
      commitSha: 'trusted_commit_sha',
      isDraft: true,
    });

    const mismatch = await processVerifiedGitHubWebhook({
      db,
      event: 'check_run',
      payload: {
        action: 'completed',
        installation: { id: 7001 },
        repository: { id: 700102, full_name: 'acme/sibling' },
        check_run: {
          id: 9001,
          name: 'CI',
          head_sha: 'trusted_commit_sha',
          conclusion: 'success',
          html_url: 'https://github.com/acme/sibling/actions/runs/9001',
          completed_at: new Date().toISOString(),
        },
      },
    });

    expect(mismatch.handled).toBe(false);
    expect(mismatch.ignoredReason).toBe('repository_mismatch');
  });

  test('pull_request mutation rejects the wrong PR number', async () => {
    const tenant = db.createTenant('PR Tenant');
    const inst = db.saveInstallation(tenant.id, 7002, 'acme');
    const repo = db.saveRepository(tenant.id, inst.id, {
      githubRepoId: 700202,
      fullName: 'acme/service',
      owner: 'acme',
      name: 'service',
      defaultBranch: 'main',
      isPrivate: false,
    });
    const finding = db.saveFinding(tenant.id, repo.id, {
      packageName: 'lodash',
      fromVersion: '3.10.1',
      toVersion: '4.17.21',
      isBreaking: true,
      status: 'open',
      changeRecord: {
        id: 'change_webhook_pr',
        packageName: 'lodash',
        ecosystem: 'npm',
        fromVersion: '3.10.1',
        toVersion: '4.17.21',
        detectedAt: new Date().toISOString(),
        source: 'registry',
        sourceUrl: 'https://registry.npmjs.org/lodash',
        rawNotes: 'Breaking lodash change',
        classification: { isBreaking: true, confidence: 1, affectedExports: [], reason: 'breaking' },
        severity: 'breaking',
      },
      impactAnalysis: {
        changeId: 'change_webhook_pr',
        repoId: repo.id,
        affectedCallSites: [],
        unaffectedCallSites: [],
        potentialCallSites: [],
        coveragePercent: 100,
        analyzedAt: new Date().toISOString(),
      },
    });
    const patch = db.savePatch(tenant.id, finding.id, 'diff');
    db.saveValidation(tenant.id, patch.id, {
      status: 'passed',
      executionLogs: 'fixture validation passed',
      durationMs: 10,
    });
    const user = db.createUser(tenant.id, 'reviewer2@example.com');
    const approval = db.approvePatch(tenant.id, patch.id, user.id, patch.diffHash);
    db.savePullRequest(tenant.id, {
      repositoryId: repo.id,
      findingId: finding.id,
      patchId: patch.id,
      approvalId: approval.id,
      githubPrNumber: 43,
      githubPrUrl: 'https://github.com/acme/service/pull/43',
      branchName: 'patchversion/lodash',
      commitSha: 'pr_commit_sha',
    });

    const mismatch = await processVerifiedGitHubWebhook({
      db,
      event: 'pull_request',
      payload: {
        action: 'closed',
        installation: { id: 7002 },
        repository: { id: 700202, full_name: 'acme/service' },
        pull_request: {
          number: 44,
          head: { sha: 'pr_commit_sha' },
          merged: true,
        },
      },
    });

    expect(mismatch.handled).toBe(false);
    expect(mismatch.ignoredReason).toBe('pull_request_mismatch');
  });
});
