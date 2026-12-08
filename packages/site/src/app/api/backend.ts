import path from 'path';
import fs from 'fs';
import os from 'os';
import { NextRequest } from 'next/server';
import {
  PatchversionDatabase,
  PostgresStore,
  IPersistenceStore,
  GitHubClient,
  WorkflowOrchestrator,
} from '@patchversion/engine';
import { User, Tenant, Session, ChangeRecord, RepositoryRecord } from '@patchversion/shared';

// Global singleton instances across Next.js API route invocations
let dbInstance: PatchversionDatabase | null = null;
let postgresInstance: PostgresStore | null = null;
let activeStore: IPersistenceStore | null = null;
let githubInstance: GitHubClient | null = null;
let orchestratorInstance: WorkflowOrchestrator | null = null;

export function _resetInstancesForTest(): void {
  dbInstance = null;
  postgresInstance = null;
  activeStore = null;
  githubInstance = null;
  orchestratorInstance = null;
}

function resolveDataDir(): string {
  if (process.env.PATCHVERSION_STATE_DIR) {
    return process.env.PATCHVERSION_STATE_DIR;
  }
  if (process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME) {
    return path.join(os.tmpdir(), '.patchversion-state');
  }
  let root = process.cwd();
  if (root.endsWith('packages' + path.sep + 'site')) {
    root = path.resolve(root, '..', '..');
  }
  const candidate = path.join(root, '.patchversion-state');
  try {
    fs.mkdirSync(candidate, { recursive: true });
    return candidate;
  } catch {
    return path.join(os.tmpdir(), '.patchversion-state');
  }
}

export function getStorageModeInfo(): {
  mode: 'postgresql-shared' | 'configured-durable' | 'transient-serverless-tmp' | 'local-workspace';
  path: string;
  isDurable: boolean;
  guaranteeNotice: string;
} {
  if (process.env.DATABASE_URL || process.env.POSTGRES_URL) {
    return {
      mode: 'postgresql-shared',
      path: 'PostgreSQL Database',
      isDurable: true,
      guaranteeNotice: 'State is persisted in shared PostgreSQL with transactional isolation and constraints.',
    };
  }
  if (process.env.PATCHVERSION_STATE_DIR) {
    return {
      mode: 'configured-durable',
      path: process.env.PATCHVERSION_STATE_DIR,
      isDurable: true,
      guaranteeNotice: 'State is written to the configured persistent state directory.',
    };
  }
  if (process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME) {
    return {
      mode: 'transient-serverless-tmp',
      path: path.join(os.tmpdir(), '.patchversion-state'),
      isDurable: false,
      guaranteeNotice:
        'Ephemeral container storage (/tmp). State does not survive across serverless microVM recycling without an external database. Deterministic demo seed ensures evaluation continuity only.',
    };
  }
  return {
    mode: 'local-workspace',
    path: path.join(process.cwd(), '.patchversion-state'),
    isDurable: true,
    guaranteeNotice: 'Local development file storage.',
  };
}

export function getPostgresStore(): PostgresStore | null {
  if (postgresInstance) {
    return postgresInstance;
  }
  if (process.env.DATABASE_URL || process.env.POSTGRES_URL) {
    postgresInstance = new PostgresStore();
    return postgresInstance;
  }
  return null;
}

export function setPostgresStore(store: PostgresStore | null): void {
  postgresInstance = store;
  if (store) {
    activeStore = store;
  }
}

export function setActiveStore(store: IPersistenceStore | null): void {
  activeStore = store;
}

export function getDatabase(): IPersistenceStore {
  if (activeStore) {
    return activeStore;
  }
  if (process.env.DATABASE_URL || process.env.POSTGRES_URL) {
    activeStore = getPostgresStore()!;
    return activeStore;
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error(
      'DATABASE_URL or POSTGRES_URL is required in production. Refusing fallback to ephemeral /tmp storage.',
    );
  }
  if (!dbInstance) {
    const dataDir = resolveDataDir();
    dbInstance = new PatchversionDatabase(dataDir);
  }
  activeStore = dbInstance;
  return activeStore;
}

/**
 * Resolves the webhook secret independently of GitHub App API credentials.
 * Fails closed in production if neither GITHUB_APP_WEBHOOK_SECRET nor GITHUB_WEBHOOK_SECRET is set.
 */
export function getWebhookSecret(): string | null {
  const secret = process.env.GITHUB_APP_WEBHOOK_SECRET || process.env.GITHUB_WEBHOOK_SECRET;
  if (secret) {
    return secret;
  }
  if (process.env.NODE_ENV === 'production') {
    return null;
  }
  return 'trypatchbay_dev_webhook_secret';
}

export function getGitHubClient(): GitHubClient {
  if (!githubInstance) {
    const appId = process.env.GITHUB_APP_ID;
    const privateKey = process.env.GITHUB_APP_PRIVATE_KEY;
    const webhookSecret = getWebhookSecret() ?? '';

    if (appId && privateKey) {
      githubInstance = new GitHubClient({
        appId,
        privateKey,
        webhookSecret,
        clientId: process.env.GITHUB_CLIENT_ID,
        clientSecret: process.env.GITHUB_CLIENT_SECRET,
      });
    } else {
      // Mock / Offline provider when live GitHub credentials are not supplied
      githubInstance = new GitHubClient(null);
    }
  }
  return githubInstance;
}

export function setGitHubClient(client: GitHubClient | null): void {
  githubInstance = client;
  // Drop cached orchestrator so the next getOrchestrator() binds the injected client.
  orchestratorInstance = null;
}

export function getOrchestrator(): WorkflowOrchestrator {
  if (!orchestratorInstance) {
    const db = getDatabase();
    const github = getGitHubClient();
    orchestratorInstance = new WorkflowOrchestrator(db, github);
  }
  return orchestratorInstance;
}

export const DEMO_TENANT_ID = 'ten_demo_workspace';
export const DEMO_USER_ID = 'usr_demo_developer';
export const DEMO_REPO_ID = 'repo_demo_checkout_service';
export const CIPHERBILL_REPO_ID = 'repo_cipherbill';
export const DEMO_FINDING_ID = 'finding_demo_mockpay_1_0_0_to_2_0_0';
export const DEMO_PATCH_ID = 'patch_demo_mockpay_1_0_0_to_2_0_0';
export const DEMO_VALIDATION_ID = 'val_demo_mockpay_1_0_0_to_2_0_0';

export interface AuthContext {
  user: User;
  tenant: Tenant;
  session: Session;
}

export interface InsufficientRoleError extends Error {
  statusCode: number;
  code: string;
}

/**
 * Enforces role-based access control (RBAC).
 * Throws an error with statusCode 403 and code FORBIDDEN_INSUFFICIENT_ROLE if the user's role is not allowed.
 */
export function assertRole(
  user: User,
  allowedRoles: Array<'owner' | 'admin' | 'member' | 'reviewer'>,
): void {
  if (!allowedRoles.includes(user.role)) {
    const error = new Error(
      `Forbidden: User role '${user.role}' is not authorized. Required: ${allowedRoles.join(', ')}`,
    ) as InsufficientRoleError;
    error.statusCode = 403;
    error.code = 'FORBIDDEN_INSUFFICIENT_ROLE';
    throw error;
  }
}

/**
 * Extracts and verifies the session token from cookies or Authorization header.
 * Enforces server-side authorization and immediate session revocation. Returns null if unauthenticated.
 */
export async function getAuthContext(request: NextRequest): Promise<AuthContext | null> {
  const db = getDatabase();

  // Try cookie first (optional-chain: plain Request fixtures may lack Next cookies)
  let token = request.cookies?.get('trypatchbay_session')?.value;

  // Fallback to Bearer token header
  if (!token) {
    const authHeader = request.headers.get('Authorization');
    if (authHeader && authHeader.startsWith('Bearer ')) {
      token = authHeader.substring(7).trim();
    }
  }

  if (!token) return null;

  const session = await db.getSession(token);
  if (!session) return null;

  // Enforce session revocation across all instances
  const isRevoked = await db.isSessionRevoked(session.id);
  if (isRevoked) return null;

  let user = await db.getUser(session.userId);
  let tenant = await db.getTenant(session.tenantId);

  // If running in an ephemeral/fresh serverless instance, reconstitute deterministic demo data
  if ((!user || !tenant || !(await db.getRepository(session.tenantId, CIPHERBILL_REPO_ID))) && (session.userId === DEMO_USER_ID || session.tenantId === DEMO_TENANT_ID)) {
    const demo = await ensureDemoTenantAndUser();
    user = demo.user;
    tenant = demo.tenant;
  }

  if (!user || user.tenantId !== session.tenantId) return null;
  if (!tenant) return null;

  return { user, tenant, session };
}

/**
 * Ensures a default demo/developer tenant and user exist for evaluation.
 */
export async function ensureDemoTenantAndUser(): Promise<{ tenant: Tenant; user: User }> {
  const db = getDatabase();
  let tenant = await db.getTenant(DEMO_TENANT_ID);
  if (!tenant) {
    tenant = await db.createTenant('TryPatchBay Demo Workspace', DEMO_TENANT_ID);
  }

  let user = (await db.getUser(DEMO_USER_ID)) ?? (await db.getUserByEmail('developer@trypatchbay.dev'));
  if (!user) {
    user = await db.createUser(tenant.id, 'developer@trypatchbay.dev', 'owner', 'patchbay-demo', undefined, DEMO_USER_ID);
  }

  // Pre-register demo installation if not already present
  const installations = await db.listInstallations(tenant.id);
  let inst = installations[0];
  if (!inst) {
    inst = await db.saveInstallation(tenant.id, 10001, 'patchbay-demo');
  }

  // Pre-register real public repository CipherBill as the primary public demo repository
  const cipherbillRepo = await db.getRepository(tenant.id, CIPHERBILL_REPO_ID);
  if (!cipherbillRepo) {
    await db.saveRepository(tenant.id, inst.id, {
      id: CIPHERBILL_REPO_ID,
      githubRepoId: 99482711,
      fullName: 'Nitish-1303/CipherBill',
      owner: 'Nitish-1303',
      name: 'CipherBill',
      defaultBranch: 'main',
      isPrivate: false,
      isDemo: false,
    });
  }

  // Seed package watch targets for CipherBill dependencies if none exist
  const watchTargets = await db.listWatchTargets(tenant.id);
  if (watchTargets.length === 0) {
    await db.saveWatchTarget(tenant.id, {
      packageName: 'next',
      ecosystem: 'npm',
      currentVersion: '15.5.23',
      latestVersion: '15.5.23',
      lastCheckedAt: new Date().toISOString(),
      status: 'up_to_date',
      isDemo: true,
      notes: 'Next.js core framework dependency',
      source: 'manual',
    });
    await db.saveWatchTarget(tenant.id, {
      packageName: 'starknet',
      ecosystem: 'npm',
      currentVersion: '6.24.1',
      latestVersion: '6.24.1',
      lastCheckedAt: new Date().toISOString(),
      status: 'up_to_date',
      isDemo: true,
      notes: 'Starknet.js client SDK',
      source: 'manual',
    });
  }

  return { tenant, user };
}

/**
 * Ensures test fixture repository (checkout-service) exists for automated regression tests.
 * Retained strictly for test infrastructure; not exposed in the user-facing public demo path.
 */
export async function ensureCheckoutServiceFixtureRepo(tenantId: string): Promise<RepositoryRecord> {
  const db = getDatabase();
  const installations = await db.listInstallations(tenantId);
  let inst = installations[0];
  if (!inst) {
    inst = await db.saveInstallation(tenantId, 10001, 'patchbay-demo');
  }

  let repo = await db.getRepository(tenantId, DEMO_REPO_ID);
  if (!repo) {
    let fixtureRepoPath = path.resolve(process.cwd(), 'fixtures/sample-repo');
    if (!fs.existsSync(fixtureRepoPath)) {
      fixtureRepoPath = path.resolve(process.cwd(), '../../fixtures/sample-repo');
    }

    repo = await db.saveRepository(tenantId, inst.id, {
      id: DEMO_REPO_ID,
      githubRepoId: 20001,
      fullName: 'patchbay-demo/checkout-service',
      owner: 'patchbay-demo',
      name: 'checkout-service',
      defaultBranch: 'main',
      isPrivate: false,
      localPath: fixtureRepoPath,
      isDemo: true,
    });
  }

  const existingFindings = await db.listFindings(tenantId, repo.id);
  if (existingFindings.length === 0) {
    const mockpayChange: ChangeRecord = {
      id: 'change_mockpay_1_0_0_to_2_0_0',
      packageName: 'mockpay',
      ecosystem: 'npm',
      fromVersion: '1.0.0',
      toVersion: '2.0.0',
      detectedAt: new Date().toISOString(),
      source: 'registry',
      sourceUrl: 'https://www.npmjs.com/package/mockpay/v/2.0.0',
      rawNotes: "BREAKING CHANGE: The 'source' parameter in charges.create has been renamed to 'payment_method'.",
      classification: {
        isBreaking: true,
        confidence: 1.0,
        affectedExports: ['charges.create'],
        reason: "BREAKING CHANGE: The 'source' parameter in charges.create has been renamed to 'payment_method'.",
      },
      severity: 'breaking',
      offlineVersions: {
        '1.0.0': 'fixtures/mockpay-1.0.0',
        '2.0.0': 'fixtures/mockpay-2.0.0',
      },
    };

    const sampleDiff = '--- a/src/createCharge.js\n+++ b/src/createCharge.js\n@@ -4,1 +4,1 @@\n-  return mockpay.charges.create({ amount, currency, source: token });\n+  return mockpay.charges.create({ amount, currency, payment_method: token });\n';

    const finding = await db.saveFinding(tenantId, repo.id, {
      id: DEMO_FINDING_ID,
      packageName: 'mockpay',
      fromVersion: '1.0.0',
      toVersion: '2.0.0',
      isBreaking: true,
      changeRecord: mockpayChange,
      impactAnalysis: {
        changeId: mockpayChange.id,
        repoId: repo.id,
        affectedCallSites: [
          {
            filePath: 'src/createCharge.js',
            line: 4,
            column: 18,
            importStatement: "const mockpay = require('mockpay');",
            callExpression: 'mockpay.charges.create({ amount, currency, source: token })',
            packageName: 'mockpay',
            exportedSymbol: 'charges.create',
          },
        ],
        unaffectedCallSites: [],
        potentialCallSites: [
          {
            filePath: 'src/createCharge.js',
            line: 14,
            column: 18,
            importStatement: "const mockpay = require('mockpay');",
            callExpression: 'mockpay.refunds.create({ chargeId })',
            packageName: 'mockpay',
            exportedSymbol: 'refunds.create',
          },
        ],
        coveragePercent: 100,
        analyzedAt: new Date().toISOString(),
      },
      status: 'validated',
    });

    const patch = await db.savePatch(tenantId, finding.id, sampleDiff, undefined, DEMO_PATCH_ID);

    await db.saveValidation(tenantId, patch.id, {
      id: DEMO_VALIDATION_ID,
      status: 'passed',
      executionProvenance: 'fixture-verified',
      proof: {
        id: 'proof_mockpay_2_0_0',
        changeId: mockpayChange.id,
        repoId: repo.id,
        baselineResult: {
          passed: 3,
          failed: 0,
          total: 3,
          output: 'PASS src/createCharge.test.js (3 passed, 0 failed, 3 total)',
          exitCode: 0,
        },
        redResult: {
          passed: 1,
          failed: 2,
          total: 3,
          output: "FAIL src/createCharge.test.js\n  ● createCharge › passes token as payment_method\n    TypeError: Parameter 'source' is no longer supported; use 'payment_method'",
          exitCode: 1,
        },
        greenResult: {
          passed: 3,
          failed: 0,
          total: 3,
          output: 'PASS src/createCharge.test.js (3 passed, 0 failed, 3 total)',
          exitCode: 0,
        },
        fixDiff: sampleDiff,
        fixedFiles: ['src/createCharge.js'],
        coverageVerified: 1,
        coverageTotal: 1,
        unverifiable: [],
        producedAt: new Date().toISOString(),
        sandboxType: 'local-process',
        durationMs: 55700,
        executionProvenance: 'fixture-verified',
      },
      executionLogs:
        '[FIXTURE-VERIFIED] Proof loaded from deterministic sample-repo verification fixture.\n' +
        'Baseline (1.0.0): Exit 0 - 3 passed, 0 failed, 3 total\n' +
        'Bumped (2.0.0):   Exit 1 - 1 passed, 2 failed, 3 total\n' +
        'After fix (2.0.0): Exit 0 - 3 passed, 0 failed, 3 total\n' +
        'Sandbox: isolated copy, secret-scrubbed, 100% call-site coverage verified.',
      durationMs: 55700,
    });
  }

  return repo;
}

