import { NextRequest, NextResponse } from 'next/server';
import {
  authorizeTenantRepository,
  RepositoryAuthorizationError,
  GitHubAppNotConfiguredError,
} from '@patchversion/engine';
import {
  getAuthContext,
  getOrchestrator,
  getGitHubClient,
  assertRole,
} from '@/app/api/backend';

export async function GET(request: NextRequest) {
  const auth = await getAuthContext(request);
  if (!auth) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { searchParams } = new URL(request.url);
  const repositoryId = searchParams.get('repositoryId') ?? undefined;

  const db = getOrchestrator().getDb();
  const prs = await db.listPullRequests(auth.tenant.id, repositoryId);
  return NextResponse.json({ pullRequests: prs });
}

/**
 * Customer-facing draft GitHub PR delivery.
 *
 * Gates (in order, so unauthorized/unverified paths never call GitHub):
 * 1. Session auth + owner/admin RBAC
 * 2. Tenant-scoped patch ownership
 * 3. Repository installation authorization (local; no remote revalidation)
 * 4. Idempotent return when a PR already exists for this patchId
 * 5. Verified validation proof + active human approval
 * 6. 503 when GitHub App is not configured (non-demo repositories)
 * 7. Orchestrator delivery (creates/adopts draft PR and persists metadata)
 */
export async function POST(request: NextRequest) {
  const auth = await getAuthContext(request);
  if (!auth) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    assertRole(auth.user, ['owner', 'admin']);
  } catch (err: unknown) {
    const errorObj = err as { message?: string; code?: string };
    return NextResponse.json(
      { error: errorObj.message || 'Forbidden', code: errorObj.code || 'FORBIDDEN_INSUFFICIENT_ROLE' },
      { status: 403 },
    );
  }

  const body = await request.json().catch(() => ({}));
  const { patchId } = body;

  if (!patchId || typeof patchId !== 'string') {
    return NextResponse.json({ error: 'patchId is required' }, { status: 400 });
  }

  const orchestrator = getOrchestrator();
  const db = orchestrator.getDb();
  const github = getGitHubClient();

  const patch = await db.getPatch(auth.tenant.id, patchId);
  if (!patch) {
    return NextResponse.json(
      { error: `Patch ${patchId} not found`, code: 'PATCH_NOT_FOUND' },
      { status: 404 },
    );
  }

  const finding = await db.getFinding(auth.tenant.id, patch.findingId);
  if (!finding) {
    return NextResponse.json(
      { error: `Finding ${patch.findingId} not found`, code: 'FINDING_NOT_FOUND' },
      { status: 404 },
    );
  }

  let repo;
  try {
    // Local tenant + installation fencing only. Remote GitHub revalidation is
    // deferred to delivery so reject paths make zero GitHub calls.
    const authorized = await authorizeTenantRepository({
      db,
      tenantId: auth.tenant.id,
      repositoryId: finding.repositoryId,
      github,
      revalidateRemote: false,
      requirePullRequestPermissions: false,
    });
    repo = authorized.repo;
  } catch (err) {
    if (err instanceof RepositoryAuthorizationError) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.code === 'REPOSITORY_NOT_FOUND' ? 404 : 403 },
      );
    }
    throw err;
  }

  // Idempotency first: delivery marks approvals as used, so re-delivery must
  // short-circuit on persisted PR state before approval/validation re-checks.
  // Only treat as idempotent when the persisted PR is for THIS patchId —
  // Postgres allows multiple patches per finding; never return another patch's PR.
  const existingPr = await db.getPullRequestByFinding(auth.tenant.id, patch.findingId);
  if (existingPr) {
    if (existingPr.patchId === patchId) {
      return NextResponse.json({
        success: true,
        pullRequest: existingPr,
        idempotent: true,
      });
    }
    return NextResponse.json(
      {
        error:
          'A pull request already exists for this finding from a different patch; create a new finding workflow or reopen delivery for the delivered patch',
        code: 'PATCH_PR_CONFLICT',
        existingPullRequestId: existingPr.id,
        existingPatchId: existingPr.patchId,
      },
      { status: 409 },
    );
  }

  const validation = await db.getValidationByPatch(auth.tenant.id, patchId);
  if (!validation || validation.status !== 'passed' || !validation.proof) {
    return NextResponse.json(
      {
        error: 'Cannot deliver PR: patch does not have a verified passing validation',
        code: 'PATCH_NOT_VERIFIED',
      },
      { status: 400 },
    );
  }

  const activeApproval = await db.getActiveApproval(auth.tenant.id, patchId);
  if (!activeApproval) {
    return NextResponse.json(
      {
        error: 'Cannot deliver pull request: patch lacks valid explicit human approval',
        code: 'APPROVAL_REQUIRED',
      },
      { status: 400 },
    );
  }
  if (activeApproval.diffHashAtApproval !== patch.diffHash) {
    return NextResponse.json(
      {
        error: 'Approval is stale: diff hash has drifted since approval was given',
        code: 'APPROVAL_STALE',
      },
      { status: 400 },
    );
  }

  // Customer (non-demo) delivery requires a configured GitHub App.
  if (!repo.isDemo && !github.isConfigured()) {
    return NextResponse.json(
      {
        error: 'GitHub App integration is not configured',
        code: 'GITHUB_NOT_CONFIGURED',
      },
      { status: 503 },
    );
  }

  try {
    const prRecord = await orchestrator.deliverPullRequest(auth.tenant.id, patchId, auth.user.id);
    return NextResponse.json({
      success: true,
      pullRequest: prRecord,
    });
  } catch (err) {
    if (err instanceof RepositoryAuthorizationError) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.code === 'REPOSITORY_NOT_FOUND' ? 404 : 403 },
      );
    }
    if (err instanceof GitHubAppNotConfiguredError) {
      return NextResponse.json(
        {
          error: 'GitHub App integration is not configured',
          code: 'GITHUB_NOT_CONFIGURED',
        },
        { status: 503 },
      );
    }

    const code = (err as { code?: string }).code;
    const statusCode = (err as { statusCode?: number }).statusCode;
    return NextResponse.json(
      {
        error: err instanceof Error ? err.message : String(err),
        ...(code ? { code } : {}),
      },
      { status: statusCode && Number.isInteger(statusCode) ? statusCode : 400 },
    );
  }
}
