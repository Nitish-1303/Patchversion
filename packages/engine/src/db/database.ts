import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import {
  Tenant,
  User,
  Session,
  InstallationRecord,
  RepositoryRecord,
  JobRecord,
  FindingRecord,
  PatchRecord,
  ValidationRecord,
  ApprovalRecord,
  PullRequestRecord,
  WebhookDeliveryRecord,
  JobType,
  WatchTargetRecord,
  InstallationOnboardingState,
  DeliveryClaimRecord,
  RepositoryScanResult,
  OAuthStateRecord,
} from '@patchversion/shared';
import {
  generateOAuthStateToken,
  hashOAuthStateToken,
  isOAuthStateExpired,
  oauthStateExpiresAt,
} from '../github/oauth-security';
import { IPersistenceStore } from './store-interface';
import { parseRequiredTenantId } from '../sandbox/execution-provider';
import {
  JOB_LEASE_TIMEOUT_MS,
  JobLeaseError,
  JobTransitionError,
  assertValidJobWorkerId,
  calculateJobRetryDelayMs,
  compareJobsForClaim,
} from './job-queue';
import {
  PatchPrConflictError,
  DeliveryReservationInvariantError,
} from '../jobs/delivery-errors';
import {
  QuotaExceededError,
  monthlyPrQuotaForPlan,
  startOfUtcMonth,
  nextUtcMonthStart,
  resolvePullRequestBillingPeriodStart,
  classifyDeliveryQuotaEligibility,
  type ActivePatchQuotaReservation,
  type DeliveryQuotaState,
  type MonthlyQuotaUsage,
  type TenantPlan,
} from '../billing/quota';
import type { DeliveryOperationRecord } from '@patchversion/shared';
import {
  AcquireDeliveryOperationLeaseInput,
  BeginCreatingPrPhaseInput,
  BeginCreatingPrPhaseResult,
  CREATING_PR_ELIGIBLE_STATUSES,
  DeliveryOperationConflictError,
  DeliveryOperationLeaseError,
  DeliveryOperationTransitionError,
  EnsureDeliveryOperationInput,
  TransitionDeliveryOperationInput,
  assertValidDeliveryOperationTransition,
  defaultDeliveryOperationRecord,
  isDeliveryOperationRecoverable,
  isTerminalDeliveryOperationStatus,
  shouldRetainQuotaAgainstDeliveryOperation,
} from './delivery-operation';

export interface PrQuotaReservationRecord {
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

export interface DatabaseSchema {
  schemaVersion: number;
  tenants: Record<string, Tenant>;
  users: Record<string, User>;
  sessions: Record<string, Session>;
  installations: Record<string, InstallationRecord>;
  repositories: Record<string, RepositoryRecord>;
  jobs: Record<string, JobRecord>;
  findings: Record<string, FindingRecord>;
  patches: Record<string, PatchRecord>;
  validations: Record<string, ValidationRecord>;
  approvals: Record<string, ApprovalRecord>;
  pullRequests: Record<string, PullRequestRecord>;
  webhookDeliveries: Record<string, WebhookDeliveryRecord>;
  watchTargets?: Record<string, WatchTargetRecord>;
  revokedSessionIds?: Record<string, string>;
  onboardingStates?: Record<string, InstallationOnboardingState>;
  oauthStates?: Record<string, OAuthStateRecord>;
  deliveryClaims?: Record<string, DeliveryClaimRecord>;
  prQuotaReservations?: Record<string, PrQuotaReservationRecord>;
  /** Keyed by patchId (tenant-scoped via record.tenantId). */
  deliveryOperations?: Record<string, DeliveryOperationRecord>;
  scanResults?: Record<string, RepositoryScanResult>;
}

const CURRENT_SCHEMA_VERSION = 1;

/**
 * Durable, transactional state database for TryPatchBay.
 * Supports multi-tenant isolation, ACID file writes, migration tracking,
 * and durable job lifecycle across worker and server restarts.
 */
export class PatchversionDatabase implements IPersistenceStore {
  private dbPath: string;
  private data: DatabaseSchema;
  private writeLock = false;
  private lastLoadedMtime = 0;
  private lastLoadedIno = 0;
  private lastLoadedSize = -1;

  constructor(dbDir: string) {
    fs.mkdirSync(dbDir, { recursive: true });
    this.dbPath = path.join(dbDir, 'patchversion-db.json');
    this.data = this.loadOrInitialize();
  }

  getDataDir(): string {
    return path.dirname(this.dbPath);
  }

  private loadOrInitialize(): DatabaseSchema {
    if (fs.existsSync(this.dbPath)) {
      try {
        const raw = fs.readFileSync(this.dbPath, 'utf8');
        try {
          const stats = fs.statSync(this.dbPath);
          this.lastLoadedMtime = stats.mtimeMs;
          this.lastLoadedIno = Number(stats.ino || 0);
          this.lastLoadedSize = stats.size;
        } catch {}
        const parsed = JSON.parse(raw) as DatabaseSchema;
        return this.migrate(parsed);
      } catch (err) {
        console.error(`Failed to read database at ${this.dbPath}, backing up and reinitializing:`, err);
        const backupPath = `${this.dbPath}.${Date.now()}.corrupt`;
        fs.renameSync(this.dbPath, backupPath);
      }
    }

    const initial: DatabaseSchema = {
      schemaVersion: CURRENT_SCHEMA_VERSION,
      tenants: {},
      users: {},
      sessions: {},
      installations: {},
      repositories: {},
      jobs: {},
      findings: {},
      patches: {},
      validations: {},
      approvals: {},
      pullRequests: {},
      webhookDeliveries: {},
      watchTargets: {},
      revokedSessionIds: {},
      onboardingStates: {},
      oauthStates: {},
      deliveryClaims: {},
      deliveryOperations: {},
      scanResults: {},
    };
    this.persist(initial);
    return initial;
  }

  private migrate(schema: DatabaseSchema): DatabaseSchema {
    let dirty = false;
    if (!schema.watchTargets) {
      schema.watchTargets = {};
      dirty = true;
    }
    if (!schema.revokedSessionIds) {
      schema.revokedSessionIds = {};
      dirty = true;
    }
    if (!schema.onboardingStates) {
      schema.onboardingStates = {};
      dirty = true;
    }
    if (!schema.oauthStates) {
      schema.oauthStates = {};
      dirty = true;
    }
    if (!schema.deliveryClaims) {
      schema.deliveryClaims = {};
      dirty = true;
    }
    if (!schema.deliveryOperations) {
      schema.deliveryOperations = {};
      dirty = true;
    }
    if (!schema.scanResults) {
      schema.scanResults = {};
      dirty = true;
    }
    if (schema.schemaVersion < CURRENT_SCHEMA_VERSION) {
      schema.schemaVersion = CURRENT_SCHEMA_VERSION;
      dirty = true;
    }
    if (dirty) {
      this.persist(schema);
    }
    return schema;
  }

  /** Atomic persistent write with write-ahead temp file and flush. */
  private persist(data: DatabaseSchema): void {
    const tmpPath = `${this.dbPath}.${crypto.randomUUID()}.tmp`;
    try {
      const serialized = JSON.stringify(data, null, 2);
      fs.writeFileSync(tmpPath, serialized, 'utf8');
      fs.renameSync(tmpPath, this.dbPath);
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) {
          fs.unlinkSync(tmpPath);
        }
      } catch {
        // ignore cleanup failure
      }
      throw err;
    }
    try {
      const stats = fs.statSync(this.dbPath);
      this.lastLoadedMtime = stats.mtimeMs;
      this.lastLoadedIno = Number(stats.ino || 0);
      this.lastLoadedSize = stats.size;
    } catch {}
  }


  public reloadFromDisk(): void {
    if (fs.existsSync(this.dbPath)) {
      try {
        const stats = fs.statSync(this.dbPath);
        this.lastLoadedMtime = stats.mtimeMs;
        this.lastLoadedIno = Number(stats.ino || 0);
        this.lastLoadedSize = stats.size;
        const raw = fs.readFileSync(this.dbPath, 'utf8');
        this.data = this.migrate(JSON.parse(raw) as DatabaseSchema);
      } catch {
        // preserve current in-memory data on read contention
      }
    }
  }

  public maybeReload(): void {
    try {
      if (fs.existsSync(this.dbPath)) {
        const stats = fs.statSync(this.dbPath);
        const inoChanged = stats.ino !== undefined && stats.ino !== 0 && Number(stats.ino) !== this.lastLoadedIno;
        const mtimeChanged = stats.mtimeMs !== this.lastLoadedMtime;
        const sizeChanged = stats.size !== this.lastLoadedSize;
        if (inoChanged || mtimeChanged || sizeChanged) {
          this.reloadFromDisk();
        }
      }
    } catch {
      // ignore
    }
  }

  public isSessionRevoked(sessionId: string): boolean {
    this.maybeReload();
    return Boolean(this.data.revokedSessionIds && this.data.revokedSessionIds[sessionId]);
  }

  private save(): void {
    this.persist(this.data);
  }

  // --- Tenants & Users ---

  createTenant(name: string, id?: string): Tenant {
    const tenantId = id || `tenant_${crypto.randomUUID()}`;
    const tenant: Tenant = {
      id: tenantId,
      name,
      plan: 'developer',
      createdAt: new Date().toISOString(),
    };
    this.data.tenants[tenantId] = tenant;
    this.save();
    return tenant;
  }

  getTenant(id: string): Tenant | null {
    return this.data.tenants[id] ?? null;
  }

  getTenantBySubscriptionId(subscriptionId: string): Tenant | null {
    this.maybeReload();
    const trimmed = (subscriptionId || '').trim();
    if (!trimmed) return null;
    return (
      Object.values(this.data.tenants).find(
        t => t.subscriptionId && t.subscriptionId.trim() === trimmed,
      ) ?? null
    );
  }

  updateTenantPlan(
    tenantId: string,
    plan: 'developer' | 'repository' | 'organization' | 'enterprise',
    subscriptionId?: string,
    subscriptionStatus?: string,
  ): Tenant | null {
    const tenant = this.data.tenants[tenantId];
    if (!tenant) return null;
    tenant.plan = plan;
    if (subscriptionId !== undefined) tenant.subscriptionId = subscriptionId;
    if (subscriptionStatus !== undefined) tenant.subscriptionStatus = subscriptionStatus;
    tenant.billingUpdatedAt = new Date().toISOString();
    this.save();
    return tenant;
  }

  private findCommittedReservationPeriodStartJson(
    tenantId: string,
    patchId: string,
    reservationsMap: Record<string, PrQuotaReservationRecord> | undefined = this.data.prQuotaReservations,
  ): string | null {
    if (!reservationsMap) return null;
    const committed = Object.values(reservationsMap)
      .filter(
        r =>
          r.tenantId === tenantId &&
          r.patchId === patchId &&
          r.status === 'committed',
      )
      .sort((a, b) => {
        const aCommitted = a.committedAt ? new Date(a.committedAt).getTime() : 0;
        const bCommitted = b.committedAt ? new Date(b.committedAt).getTime() : 0;
        if (bCommitted !== aCommitted) return bCommitted - aCommitted;
        return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
      });
    return committed[0]?.periodStart ?? null;
  }

  private countMonthlyPullRequestsUnlocked(
    tenantId: string,
    sinceDate: Date,
    reservationsMap: Record<string, PrQuotaReservationRecord> | undefined = this.data.prQuotaReservations,
    opsMap: Record<string, DeliveryOperationRecord> | undefined = this.data.deliveryOperations,
  ): number {
    const periodStart = startOfUtcMonth(sinceDate);
    const periodStartIso = periodStart.toISOString();
    const periodEndIso = nextUtcMonthStart(periodStart).toISOString();
    return Object.values(this.data.pullRequests).filter(pr => {
      if (pr.tenantId !== tenantId || pr.isSimulation) return false;
      const committedPeriod = this.findCommittedReservationPeriodStartJson(
        tenantId,
        pr.patchId,
        reservationsMap,
      );
      const op = opsMap?.[pr.patchId];
      const opPeriod = op && op.tenantId === tenantId ? op.periodStart ?? null : null;
      const attributed = resolvePullRequestBillingPeriodStart({
        prCreatedAt: pr.createdAt,
        reservationPeriodStart: committedPeriod,
        operationPeriodStart: opPeriod,
      });
      return attributed >= periodStartIso && attributed < periodEndIso;
    }).length;
  }

  private countHeldReservationsUnlocked(
    tenantId: string,
    periodStartIso: string,
    nowMs: number,
    excludePatchId?: string,
    reservationsMap: Record<string, PrQuotaReservationRecord> | undefined = this.data.prQuotaReservations,
    opsMap: Record<string, DeliveryOperationRecord> | undefined = this.data.deliveryOperations,
  ): number {
    if (!reservationsMap) return 0;
    return Object.values(reservationsMap).filter(r => {
      if (r.tenantId !== tenantId || r.status !== 'reserved') return false;
      if (excludePatchId && r.patchId === excludePatchId) return false;
      const resPeriod = startOfUtcMonth(new Date(r.periodStart)).toISOString();
      if (resPeriod !== periodStartIso) return false;
      if (new Date(r.expiresAt).getTime() > nowMs) return true;
      return this.hasQuotaRetainingDeliveryOperation(tenantId, r.patchId, opsMap);
    }).length;
  }

  getMonthlyPullRequestCount(tenantId: string, sinceDate: Date): number {
    this.maybeReload();
    return this.countMonthlyPullRequestsUnlocked(tenantId, sinceDate);
  }

  getMonthlyQuotaUsage(tenantId: string, now = new Date()): MonthlyQuotaUsage {
    this.maybeReload();
    const tenant = this.getTenant(tenantId);
    if (!tenant) {
      throw new Error(`Tenant ${tenantId} not found`);
    }
    const periodStart = startOfUtcMonth(now);
    const periodEnd = nextUtcMonthStart(periodStart);
    const periodStartIso = periodStart.toISOString();
    const periodEndIso = periodEnd.toISOString();
    const used = this.countMonthlyPullRequestsUnlocked(tenantId, periodStart);
    const held = this.countHeldReservationsUnlocked(tenantId, periodStartIso, Date.now());
    const limit = monthlyPrQuotaForPlan(tenant.plan);
    const total = used + held;
    const remaining = Number.isFinite(limit) ? Math.max(0, limit - total) : Number.POSITIVE_INFINITY;
    return {
      periodStart: periodStartIso,
      periodEnd: periodEndIso,
      used,
      held,
      total,
      limit,
      remaining,
    };
  }

  getDeliveryQuotaState(tenantId: string, patchId: string): DeliveryQuotaState {
    this.maybeReload();
    const tenant = this.getTenant(tenantId);
    if (!tenant) {
      throw new Error(`Tenant ${tenantId} not found`);
    }
    const nowMs = Date.now();
    const currentPeriodStart = startOfUtcMonth(new Date(nowMs)).toISOString();
    const plan = (tenant.plan || 'developer') as TenantPlan;
    const limit = monthlyPrQuotaForPlan(plan);

    const rawOp = this.data.deliveryOperations?.[patchId];
    const op = rawOp && rawOp.tenantId === tenantId ? rawOp : null;

    const allReservations = Object.values(this.data.prQuotaReservations || {});
    // Exact-ID lookup without tenant/patch filter so foreign ownership is detected fail-closed.
    const linkedRaw = op?.reservationId
      ? allReservations.find(r => r.id === op.reservationId) ?? null
      : null;

    const patchReservations = allReservations.filter(
      r => r.tenantId === tenantId && r.patchId === patchId,
    );
    const hasReservationHistory = patchReservations.length > 0;
    const hasCommittedReservation = patchReservations.some(r => r.status === 'committed');

    const eligibility = classifyDeliveryQuotaEligibility({
      tenantId,
      patchId,
      currentPeriodStart,
      operation: op
        ? {
            status: op.status,
            reservationId: op.reservationId,
            periodStart: op.periodStart,
          }
        : null,
      linkedReservation: linkedRaw
        ? {
            id: linkedRaw.id,
            tenantId: linkedRaw.tenantId,
            patchId: linkedRaw.patchId,
            periodStart: linkedRaw.periodStart,
            status: linkedRaw.status,
          }
        : null,
      hasReservationHistory,
      hasCommittedReservation,
      reservationTableAvailable: true,
    });

    let activeRaw: PrQuotaReservationRecord | null = null;
    if (op?.reservationId) {
      if (
        linkedRaw &&
        linkedRaw.tenantId === tenantId &&
        linkedRaw.patchId === patchId &&
        linkedRaw.status === 'reserved'
      ) {
        activeRaw = linkedRaw;
      }
    } else {
      // Include current-month and prior-month reserved rows (e.g., UTC midnight rollover
      // between claimDelivery and post-claim authorization), while excluding future months.
      const candidateReserved = patchReservations
        .filter(r => {
          if (r.status !== 'reserved') return false;
          const normalized = startOfUtcMonth(new Date(r.periodStart)).toISOString();
          return normalized <= currentPeriodStart;
        })
        .sort((a, b) => {
          const aUnexpired = new Date(a.expiresAt).getTime() > nowMs ? 1 : 0;
          const bUnexpired = new Date(b.expiresAt).getTime() > nowMs ? 1 : 0;
          if (aUnexpired !== bUnexpired) return bUnexpired - aUnexpired;
          const timeDiff = new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
          if (timeDiff !== 0) return timeDiff;
          return b.id.localeCompare(a.id);
        });
      activeRaw = candidateReserved[0] ?? null;
    }

    let activeReservation: ActivePatchQuotaReservation | null = null;
    if (activeRaw) {
      const normalizedPeriod = startOfUtcMonth(new Date(activeRaw.periodStart)).toISOString();
      activeReservation = {
        id: activeRaw.id,
        tenantId: activeRaw.tenantId,
        patchId: activeRaw.patchId,
        periodStart: normalizedPeriod,
        status: activeRaw.status,
        workerId: activeRaw.workerId,
        expiresAt: activeRaw.expiresAt,
        isExpired: new Date(activeRaw.expiresAt).getTime() <= nowMs,
        isPriorMonth: normalizedPeriod < currentPeriodStart,
      };
    }

    const rawClaim = this.data.deliveryClaims?.[patchId];
    const deliveryClaim =
      rawClaim && rawClaim.tenantId === tenantId
        ? {
            id: rawClaim.id,
            tenantId: rawClaim.tenantId,
            patchId: rawClaim.patchId,
            workerId: rawClaim.workerId,
            status: rawClaim.status,
            expiresAt: rawClaim.expiresAt,
            isExpired: new Date(rawClaim.expiresAt).getTime() <= nowMs,
          }
        : null;

    return {
      currentPeriodStart,
      plan,
      limit,
      eligibility,
      activeReservation,
      deliveryClaim,
      hasReservationHistory,
      hasCommittedReservation,
      reservationTableAvailable: true,
      operation: op
        ? {
            status: op.status,
            reservationId: op.reservationId,
            periodStart: op.periodStart,
            workerId: op.workerId,
            leaseExpiresAt: op.leaseExpiresAt,
            isLeaseExpired:
              !op.leaseExpiresAt || new Date(op.leaseExpiresAt).getTime() <= nowMs,
            githubRequestPhase: op.githubRequestPhase,
            githubPrNumber: op.githubPrNumber,
          }
        : undefined,
    };
  }

  createUser(
    tenantId: string,
    email: string,
    role: 'owner' | 'admin' | 'member' | 'reviewer' = 'member',
    githubLogin?: string,
    githubUserId?: string,
    id?: string,
    passwordHash?: string,
  ): User {
    if (!this.data.tenants[tenantId]) {
      throw new Error(`Tenant ${tenantId} does not exist`);
    }
    const userId = id || `user_${crypto.randomUUID()}`;
    if (githubUserId) {
      const existingGithub = Object.values(this.data.users).find(u => u.githubUserId === githubUserId);
      if (existingGithub) {
        throw new Error(`GitHub identity ${githubUserId} is already linked to another account`);
      }
    }
    const user: User = {
      id: userId,
      tenantId,
      email,
      role,
      githubLogin,
      githubUserId,
      passwordHash,
      createdAt: new Date().toISOString(),
    };
    this.data.users[userId] = user;
    this.save();
    return user;
  }

  getUser(id: string): User | null {
    return this.data.users[id] ?? null;
  }

  getUserByEmail(email: string): User | null {
    return Object.values(this.data.users).find(u => u.email.toLowerCase() === email.toLowerCase()) ?? null;
  }

  getUserByGithubUserId(githubUserId: string): User | null {
    if (!githubUserId) return null;
    return Object.values(this.data.users).find(u => u.githubUserId === githubUserId) ?? null;
  }

  linkGithubAccount(userId: string, githubLogin: string, githubUserId: string): User {
    const user = this.data.users[userId];
    if (!user) throw new Error(`User ${userId} does not exist`);
    user.githubLogin = githubLogin;
    user.githubUserId = githubUserId;
    this.save();
    return user;
  }

  // --- Sessions & Auth ---

  private getSessionSigningSecret(): string {
    const secret = process.env.PATCHVERSION_SESSION_SECRET;
    if (secret && secret.trim().length >= 32) {
      return secret.trim();
    }
    if (secret && secret.trim().length > 0) {
      if (process.env.NODE_ENV === 'production') {
        throw new Error(
          'SECURITY VIOLATION: PATCHVERSION_SESSION_SECRET must be at least 32 characters long in production environments.'
        );
      }
      return secret.trim();
    }
    if (process.env.NODE_ENV === 'production') {
      throw new Error(
        'SECURITY VIOLATION: PATCHVERSION_SESSION_SECRET is required in production environments. Refusing to use fallback secret.'
      );
    }
    return 'patchversion-serverless-dev-secret-v1';
  }

  createSession(userId: string, expiresInHours = 24): Session {
    const user = this.getUser(userId);
    if (!user) throw new Error(`User ${userId} does not exist`);

    const id = `sess_${crypto.randomUUID()}`;
    const now = new Date();
    const expiresAt = new Date(now.getTime() + expiresInHours * 3600 * 1000).toISOString();
    const secret = this.getSessionSigningSecret();
    const body = Buffer.from(
      JSON.stringify({
        id,
        userId,
        tenantId: user.tenantId,
        expiresAt,
        createdAt: now.toISOString(),
      }),
    ).toString('base64url');
    const sig = crypto.createHmac('sha256', secret).update(body).digest('base64url');
    const token = `v1.${body}.${sig}`;

    const session: Session = {
      id,
      userId,
      tenantId: user.tenantId,
      token,
      expiresAt,
      createdAt: now.toISOString(),
    };

    this.data.sessions[token] = session;
    this.save();
    return session;
  }

  getSession(token: string): Session | null {
    this.maybeReload();
    if (token.startsWith('v1.')) {
      const parts = token.split('.');
      if (parts.length === 3) {
        const [, body, sig] = parts;
        try {
          const secret = this.getSessionSigningSecret();
          const expectedSig = crypto.createHmac('sha256', secret).update(body).digest('base64url');
          const sigBuf = Buffer.from(sig);
          const expectedBuf = Buffer.from(expectedSig);
          if (sigBuf.length === expectedBuf.length && crypto.timingSafeEqual(sigBuf, expectedBuf)) {
            const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
            if (new Date(payload.expiresAt).getTime() < Date.now()) {
              return null;
            }
            if (this.data.revokedSessionIds && this.data.revokedSessionIds[payload.id]) {
              return null;
            }
            return {
              id: payload.id,
              userId: payload.userId,
              tenantId: payload.tenantId,
              token,
              expiresAt: payload.expiresAt,
              createdAt: payload.createdAt,
            };
          } else {
            return null;
          }
        } catch {
          return null;
        }
      }
    }

    const session = this.data.sessions[token];
    if (!session) return null;
    if (this.isSessionRevoked(session.id)) return null;
    if (new Date(session.expiresAt).getTime() < Date.now()) {
      delete this.data.sessions[token];
      this.save();
      return null;
    }
    return session;
  }

  revokeSession(token: string): boolean {
    let revoked = false;
    if (token.startsWith('v1.')) {
      const parts = token.split('.');
      if (parts.length === 3) {
        try {
          const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
          if (!this.data.revokedSessionIds) {
            this.data.revokedSessionIds = {};
          }
          this.data.revokedSessionIds[payload.id] = new Date().toISOString();
          revoked = true;
        } catch {
          // ignore parse error on invalid token
        }
      }
    }
    if (this.data.sessions[token]) {
      delete this.data.sessions[token];
      revoked = true;
    }
    if (revoked) {
      this.save();
      return true;
    }
    return false;
  }

  // --- GitHub Installations & Repositories ---

  saveInstallation(
    tenantId: string,
    githubInstallationId: number,
    accountLogin: string,
    accountType: 'User' | 'Organization' = 'User',
  ): InstallationRecord {
    if (!this.data.tenants[tenantId]) throw new Error(`Tenant ${tenantId} not found`);

    const existingForOther = Object.values(this.data.installations).find(
      i => i.githubInstallationId === githubInstallationId && i.tenantId !== tenantId,
    );
    if (existingForOther) {
      throw new Error(`Cross-tenant collision: GitHub installation ${githubInstallationId} belongs to another tenant`);
    }

    let existing = Object.values(this.data.installations).find(
      i => i.githubInstallationId === githubInstallationId && i.tenantId === tenantId,
    );

    const now = new Date().toISOString();
    if (existing) {
      existing.accountLogin = accountLogin;
      existing.status = 'active';
      existing.updatedAt = now;
    } else {
      const id = `inst_${crypto.randomUUID()}`;
      existing = {
        id,
        tenantId,
        githubInstallationId,
        accountLogin,
        accountType,
        status: 'active',
        createdAt: now,
        updatedAt: now,
      };
      this.data.installations[id] = existing;
    }
    this.save();
    return existing;
  }

  getInstallation(tenantId: string, id: string): InstallationRecord | null {
    const inst = this.data.installations[id];
    if (inst && inst.tenantId === tenantId) return inst;
    const numId = Number(id);
    if (!isNaN(numId)) {
      const byGithub = Object.values(this.data.installations).find(
        i => i.tenantId === tenantId && i.githubInstallationId === numId,
      );
      if (byGithub) return byGithub;
    }
    return null;
  }

  getInstallationByGithubId(githubInstallationId: number): InstallationRecord | null {
    return Object.values(this.data.installations).find(i => i.githubInstallationId === githubInstallationId) ?? null;
  }

  listInstallations(tenantId: string): InstallationRecord[] {
    return Object.values(this.data.installations).filter(i => i.tenantId === tenantId && i.status === 'active');
  }

  updateInstallationStatus(
    tenantId: string,
    githubInstallationId: number,
    status: 'active' | 'suspended' | 'deleted',
    eventTimeMs?: number,
  ): boolean {
    const inst = Object.values(this.data.installations).find(
      i => i.githubInstallationId === githubInstallationId && i.tenantId === tenantId,
    );
    if (!inst) return false;
    // Guard against out-of-order events resurrecting deleted installation
    if (inst.status === 'deleted' && status !== 'deleted') {
      return false;
    }
    if (typeof eventTimeMs === 'number' && inst.lastEventAt) {
      const last = new Date(inst.lastEventAt).getTime();
      if (!Number.isNaN(last) && eventTimeMs < last) {
        return false;
      }
    }
    const now = new Date().toISOString();
    inst.status = status;
    inst.updatedAt = now;
    if (typeof eventTimeMs === 'number') {
      inst.lastEventAt = new Date(eventTimeMs).toISOString();
    }

    if (status === 'deleted') {
      for (const repo of Object.values(this.data.repositories)) {
        if (repo.installationId === inst.id && repo.tenantId === tenantId) {
          repo.status = 'revoked';
          repo.updatedAt = now;
        }
      }
    }

    this.save();
    return true;
  }

  saveRepository(
    tenantId: string,
    installationId: string,
    repoData: {
      id?: string;
      githubRepoId: number;
      fullName: string;
      owner: string;
      name: string;
      defaultBranch: string;
      isPrivate: boolean;
      localPath?: string;
      isDemo?: boolean;
    },
  ): RepositoryRecord {
    const inst = this.getInstallation(tenantId, installationId);
    if (!inst) throw new Error(`Installation ${installationId} not found for tenant ${tenantId}`);

    if (repoData.id && this.data.repositories[repoData.id] && this.data.repositories[repoData.id].tenantId !== tenantId) {
      throw new Error(`Cross-tenant collision: repository ID ${repoData.id} belongs to another tenant`);
    }

    const otherWithSameGithubId = Object.values(this.data.repositories).find(
      r => r.githubRepoId === repoData.githubRepoId && r.tenantId !== tenantId,
    );
    if (otherWithSameGithubId) {
      throw new Error(`Cross-tenant collision: GitHub repository ID ${repoData.githubRepoId} belongs to another tenant`);
    }

    let existing = Object.values(this.data.repositories).find(
      r =>
        r.tenantId === tenantId &&
        ((repoData.id && r.id === repoData.id) ||
          r.githubRepoId === repoData.githubRepoId ||
          r.fullName.toLowerCase() === repoData.fullName.toLowerCase()),
    );

    const now = new Date().toISOString();
    if (existing) {
      if (existing.githubRepoId !== repoData.githubRepoId && !existing.isDemo) {
        throw new Error(`Immutable identity violation: cannot change GitHub repository ID from ${existing.githubRepoId} to ${repoData.githubRepoId}`);
      }
      if (existing.installationId !== inst.id) {
        existing.installationId = inst.id;
      }
      existing.fullName = repoData.fullName;
      existing.owner = repoData.owner;
      existing.name = repoData.name;
      existing.defaultBranch = repoData.defaultBranch;
      existing.isPrivate = repoData.isPrivate;
      existing.status = 'connected';
      if (repoData.localPath) existing.localPath = repoData.localPath;
      if (typeof repoData.isDemo === 'boolean') existing.isDemo = repoData.isDemo;
      existing.updatedAt = now;
    } else {
      const id = repoData.id ?? `repo_${crypto.randomUUID()}`;
      existing = {
        id,
        tenantId,
        installationId: inst.id,
        githubRepoId: repoData.githubRepoId,
        fullName: repoData.fullName,
        owner: repoData.owner,
        name: repoData.name,
        defaultBranch: repoData.defaultBranch,
        isPrivate: repoData.isPrivate,
        status: 'connected',
        localPath: repoData.localPath,
        isDemo: repoData.isDemo,
        createdAt: now,
        updatedAt: now,
      };
      this.data.repositories[id] = existing;
    }
    this.save();
    return existing;
  }

  getRepository(tenantId: string, id: string): RepositoryRecord | null {
    if (!id || typeof id !== 'string') return null;
    const direct = this.data.repositories[id];
    if (direct && direct.tenantId === tenantId) return direct;

    const normalizedId = id.trim().toLowerCase();

    // Check by numeric githubRepoId
    if (/^\d+$/.test(normalizedId)) {
      const numId = Number(normalizedId);
      const byGithubId = Object.values(this.data.repositories).filter(
        r => r.tenantId === tenantId && r.githubRepoId === numId,
      );
      if (byGithubId.length === 1) return byGithubId[0];
      if (byGithubId.length > 1) return null;
    }

    // Match by full name (owner/repo)
    const byFullName = Object.values(this.data.repositories).filter(
      r => r.tenantId === tenantId && r.fullName.toLowerCase() === normalizedId,
    );
    if (byFullName.length === 1) return byFullName[0];
    if (byFullName.length > 1) return null;

    // Match by short name only if unique across the tenant; reject as ambiguous if duplicate
    const byName = Object.values(this.data.repositories).filter(
      r => r.tenantId === tenantId && r.name.toLowerCase() === normalizedId,
    );
    if (byName.length === 1) return byName[0];
    if (byName.length > 1) {
      return null;
    }

    return null;
  }

  listRepositories(tenantId: string): RepositoryRecord[] {
    return Object.values(this.data.repositories).filter(r => r.tenantId === tenantId && r.status === 'connected');
  }

  revokeRepository(tenantId: string, id: string): boolean {
    const repo = this.data.repositories[id];
    if (!repo || repo.tenantId !== tenantId) return false;
    repo.status = 'revoked';
    repo.updatedAt = new Date().toISOString();
    this.save();
    return true;
  }

  revokeRepositoryByGithubId(tenantId: string, githubRepoId: number): boolean {
    const repo = Object.values(this.data.repositories).find(
      r => r.tenantId === tenantId && r.githubRepoId === githubRepoId,
    );
    if (!repo) return false;
    repo.status = 'revoked';
    repo.updatedAt = new Date().toISOString();
    this.save();
    return true;
  }

  // --- Durable Jobs & Queue ---

  createJob<TPayload>(
    tenantId: string,
    repositoryId: string,
    type: JobType,
    payload: TPayload,
    maxAttempts = 3,
  ): JobRecord<TPayload> {
    this.maybeReload();
    const requiredTenant = parseRequiredTenantId(tenantId);
    if (!requiredTenant) {
      throw new Error(`Repository ${repositoryId} not found for tenant ${tenantId}`);
    }
    const repo = this.getRepository(requiredTenant, repositoryId);
    if (!repo) throw new Error(`Repository ${repositoryId} not found for tenant ${tenantId}`);

    const id = `job_${crypto.randomUUID()}`;
    const now = new Date().toISOString();
    const safeMaxAttempts = Number.isInteger(maxAttempts) && maxAttempts > 0 ? maxAttempts : 3;
    const job: JobRecord<TPayload> = {
      id,
      tenantId: requiredTenant,
      repositoryId,
      type,
      status: 'queued',
      payload,
      attempts: 0,
      maxAttempts: safeMaxAttempts,
      runAfter: now,
      createdAt: now,
      updatedAt: now,
    };

    this.data.jobs[id] = job as JobRecord;
    this.save();
    return { ...job };
  }

  getJob(tenantId: string, id: string): JobRecord | null {
    this.maybeReload();
    const requiredTenant = parseRequiredTenantId(tenantId);
    if (!requiredTenant) return null;
    const job = this.data.jobs[id];
    if (!job || job.tenantId !== requiredTenant) return null;
    return { ...job };
  }

  listJobs(tenantId: string, repositoryId?: string): JobRecord[] {
    this.maybeReload();
    const requiredTenant = parseRequiredTenantId(tenantId);
    if (!requiredTenant) return [];
    return Object.values(this.data.jobs)
      .filter((j) => j.tenantId === requiredTenant && (!repositoryId || j.repositoryId === repositoryId))
      .sort((a, b) => {
        const diff = new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
        if (diff !== 0) return diff;
        return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
      })
      .map((j) => ({ ...j }));
  }

  claimNextJob(tenantId: string, workerId: string): JobRecord | null {
    this.maybeReload();
    const requiredTenant = parseRequiredTenantId(tenantId);
    if (!requiredTenant) return null;
    const validWorkerId = assertValidJobWorkerId(workerId);

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    let mutated = false;

    // Phase 1: recover expired running leases for this tenant only before claiming.
    for (const job of Object.values(this.data.jobs)) {
      if (job.tenantId !== requiredTenant) continue;
      if (job.status === 'running' && job.lockedAt) {
        const lockAge = nowMs - new Date(job.lockedAt).getTime();
        if (lockAge > JOB_LEASE_TIMEOUT_MS) {
          if (job.attempts < job.maxAttempts) {
            job.status = 'queued';
          } else {
            job.status = 'failed';
            job.error = 'Job abandoned by worker and exceeded max attempts';
          }
          job.lockedAt = undefined;
          job.lockedBy = undefined;
          job.updatedAt = nowIso;
          mutated = true;
        }
      }
    }

    // Phase 2: deterministically claim the next eligible queued job in FIFO order
    // (runAfter ASC, createdAt ASC, id ASC) within the same call.
    const eligible = Object.values(this.data.jobs)
      .filter(
        (job) =>
          job.tenantId === requiredTenant &&
          job.status === 'queued' &&
          new Date(job.runAfter).getTime() <= nowMs,
      )
      .sort(compareJobsForClaim);

    if (eligible.length > 0) {
      const job = eligible[0];
      job.status = 'running';
      job.lockedAt = nowIso;
      job.lockedBy = validWorkerId;
      job.attempts += 1;
      job.updatedAt = nowIso;
      this.save();
      return { ...job };
    }

    if (mutated) {
      this.save();
    }
    return null;
  }

  renewJobLease(tenantId: string, jobId: string, workerId: string): JobRecord {
    this.maybeReload();
    const requiredTenant = parseRequiredTenantId(tenantId);
    const job = requiredTenant ? this.data.jobs[jobId] : undefined;
    if (!requiredTenant || !job || job.tenantId !== requiredTenant) {
      throw new Error(`Job ${jobId} not found`);
    }
    const validWorkerId = assertValidJobWorkerId(workerId, jobId);
    if (job.status !== 'running') {
      throw new JobTransitionError(jobId, job.status, 'running');
    }
    if (!job.lockedBy || !job.lockedAt) {
      throw new JobLeaseError({ jobId, reason: 'not_locked', expectedWorkerId: validWorkerId });
    }
    if (job.lockedBy !== validWorkerId) {
      throw new JobLeaseError({
        jobId,
        reason: 'worker_mismatch',
        expectedWorkerId: validWorkerId,
        actualWorkerId: job.lockedBy,
      });
    }
    const nowMs = Date.now();
    if (nowMs - new Date(job.lockedAt).getTime() > JOB_LEASE_TIMEOUT_MS) {
      throw new JobLeaseError({
        jobId,
        reason: 'lease_expired',
        expectedWorkerId: validWorkerId,
        actualWorkerId: job.lockedBy,
      });
    }

    const nowIso = new Date(nowMs).toISOString();
    job.lockedAt = nowIso;
    job.updatedAt = nowIso;
    this.save();
    return { ...job };
  }

  completeJob<TResult>(tenantId: string, jobId: string, result?: TResult, workerId?: string): void {
    this.maybeReload();
    const requiredTenant = parseRequiredTenantId(tenantId);
    const job = requiredTenant ? this.data.jobs[jobId] : undefined;
    if (!requiredTenant || !job || job.tenantId !== requiredTenant) {
      throw new Error(`Job ${jobId} not found`);
    }
    if (job.status === 'completed') {
      // Legacy no-workerId compatibility path: immutable no-op preserving original result.
      if (workerId === undefined) {
        return;
      }
      assertValidJobWorkerId(workerId, jobId);
      throw new JobTransitionError(jobId, 'completed', 'completed');
    }
    if (job.status !== 'running') {
      throw new JobTransitionError(jobId, job.status, 'completed');
    }

    // Normal running-job completion strictly requires valid worker ownership and live lease.
    const validWorkerId = assertValidJobWorkerId(workerId, jobId);
    if (!job.lockedBy || !job.lockedAt) {
      throw new JobLeaseError({ jobId, reason: 'not_locked', expectedWorkerId: validWorkerId });
    }
    if (job.lockedBy !== validWorkerId) {
      throw new JobLeaseError({
        jobId,
        reason: 'worker_mismatch',
        expectedWorkerId: validWorkerId,
        actualWorkerId: job.lockedBy,
      });
    }
    const nowMs = Date.now();
    if (nowMs - new Date(job.lockedAt).getTime() > JOB_LEASE_TIMEOUT_MS) {
      throw new JobLeaseError({
        jobId,
        reason: 'lease_expired',
        expectedWorkerId: validWorkerId,
        actualWorkerId: job.lockedBy,
      });
    }

    job.status = 'completed';
    job.result = result;
    job.lockedAt = undefined;
    job.lockedBy = undefined;
    job.updatedAt = new Date(nowMs).toISOString();
    this.save();
  }

  failJob(
    tenantId: string,
    jobId: string,
    error: string,
    retryable = true,
    retryDelayMs?: number,
    workerId?: string,
  ): void {
    this.maybeReload();
    const requiredTenant = parseRequiredTenantId(tenantId);
    const job = requiredTenant ? this.data.jobs[jobId] : undefined;
    if (!requiredTenant || !job || job.tenantId !== requiredTenant) {
      throw new Error(`Job ${jobId} not found`);
    }
    if (job.status !== 'running') {
      throw new JobTransitionError(jobId, job.status, retryable ? 'queued' : 'failed');
    }

    // Normal running-job failure strictly requires valid worker ownership and live lease.
    const validWorkerId = assertValidJobWorkerId(workerId, jobId);
    if (!job.lockedBy || !job.lockedAt) {
      throw new JobLeaseError({ jobId, reason: 'not_locked', expectedWorkerId: validWorkerId });
    }
    if (job.lockedBy !== validWorkerId) {
      throw new JobLeaseError({
        jobId,
        reason: 'worker_mismatch',
        expectedWorkerId: validWorkerId,
        actualWorkerId: job.lockedBy,
      });
    }
    const nowMs = Date.now();
    if (nowMs - new Date(job.lockedAt).getTime() > JOB_LEASE_TIMEOUT_MS) {
      throw new JobLeaseError({
        jobId,
        reason: 'lease_expired',
        expectedWorkerId: validWorkerId,
        actualWorkerId: job.lockedBy,
      });
    }

    if (retryable && job.attempts < job.maxAttempts) {
      const delayMs = calculateJobRetryDelayMs(job.attempts, retryDelayMs);
      job.status = 'queued';
      job.error = error;
      job.runAfter = new Date(nowMs + delayMs).toISOString();
    } else {
      job.status = 'failed';
      job.error = error;
    }
    job.lockedAt = undefined;
    job.lockedBy = undefined;
    job.updatedAt = new Date(nowMs).toISOString();
    this.save();
  }

  // --- Findings, Patches & Validations ---

  saveFinding(
    tenantId: string,
    repositoryId: string,
    data: Omit<FindingRecord, 'id' | 'tenantId' | 'repositoryId' | 'createdAt'> & { id?: string },
  ): FindingRecord {
    const repo = this.getRepository(tenantId, repositoryId);
    if (!repo) throw new Error(`Repository ${repositoryId} not found for tenant ${tenantId}`);

    if (data.id && this.data.findings[data.id]) {
      if (this.data.findings[data.id].tenantId !== tenantId) {
        throw new Error(`Cross-tenant collision: finding ID ${data.id} belongs to another tenant`);
      }
      if (this.data.findings[data.id].repositoryId !== repositoryId) {
        throw new Error(`Immutable parent violation: cannot reassign finding ${data.id} to repository ${repositoryId}`);
      }
    }

    let existing = data.id ? this.data.findings[data.id] : undefined;
    if (!existing) {
      existing = Object.values(this.data.findings).find(
        f =>
          f.tenantId === tenantId &&
          f.repositoryId === repositoryId &&
          f.packageName === data.packageName &&
          f.fromVersion === data.fromVersion &&
          f.toVersion === data.toVersion,
      );
    }
    const id = existing?.id ?? data.id ?? `finding_${crypto.randomUUID()}`;
    const finding: FindingRecord = {
      ...data,
      id,
      tenantId,
      repositoryId,
      createdAt: existing?.createdAt ?? new Date().toISOString(),
    };
    this.data.findings[id] = finding;
    this.save();
    return finding;
  }

  getFinding(tenantId: string, id: string): FindingRecord | null {
    const f = this.data.findings[id];
    if (!f || f.tenantId !== tenantId) return null;
    return f;
  }

  listFindings(tenantId: string, repositoryId?: string): FindingRecord[] {
    return Object.values(this.data.findings).filter(
      f => f.tenantId === tenantId && (!repositoryId || f.repositoryId === repositoryId),
    ).sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  }

  savePatch(
    tenantId: string,
    findingId: string,
    diffContent: string,
    lockfileUpdates?: string,
    explicitId?: string,
  ): PatchRecord {
    const finding = this.getFinding(tenantId, findingId);
    if (!finding) throw new Error(`Finding ${findingId} not found for tenant ${tenantId}`);

    if (explicitId && this.data.patches[explicitId]) {
      if (this.data.patches[explicitId].tenantId !== tenantId) {
        throw new Error(`Cross-tenant collision: patch ID ${explicitId} belongs to another tenant`);
      }
      if (this.data.patches[explicitId].findingId !== findingId) {
        throw new Error(`Immutable parent violation: cannot reassign patch ${explicitId} to finding ${findingId}`);
      }
    }

    // Compute reproducible SHA-256 diff hash
    const normalizedDiff = diffContent.replace(/\r\n/g, '\n').trim();
    const diffHash = crypto.createHash('sha256').update(normalizedDiff).digest('hex');

    const existing = explicitId ? this.data.patches[explicitId] : this.getPatchByFinding(tenantId, findingId);
    const id = explicitId ?? existing?.id ?? `patch_${crypto.randomUUID()}`;
    const patch: PatchRecord = {
      id,
      tenantId,
      findingId,
      diffContent,
      diffHash,
      lockfileUpdates,
      status: 'generated',
      createdAt: existing?.createdAt ?? new Date().toISOString(),
    };
    this.data.patches[id] = patch;
    this.save();
    return patch;
  }

  getPatch(tenantId: string, id: string): PatchRecord | null {
    const patch = this.data.patches[id];
    if (!patch || patch.tenantId !== tenantId) return null;
    return patch;
  }

  getPatchByFinding(tenantId: string, findingId: string): PatchRecord | null {
    return Object.values(this.data.patches).find(
      p => p.tenantId === tenantId && p.findingId === findingId,
    ) ?? null;
  }

  saveValidation(
    tenantId: string,
    patchId: string,
    data: Omit<ValidationRecord, 'id' | 'tenantId' | 'patchId' | 'createdAt'> & { id?: string },
  ): ValidationRecord {
    const patch = this.getPatch(tenantId, patchId);
    if (!patch) throw new Error(`Patch ${patchId} not found for tenant ${tenantId}`);

    if (data.id && this.data.validations[data.id]) {
      if (this.data.validations[data.id].tenantId !== tenantId) {
        throw new Error(`Cross-tenant collision: validation ID ${data.id} belongs to another tenant`);
      }
      if (this.data.validations[data.id].patchId !== patchId) {
        throw new Error(`Immutable parent violation: cannot reassign validation ${data.id} to patch ${patchId}`);
      }
    }

    const existing = data.id ? this.data.validations[data.id] : this.getValidationByPatch(tenantId, patchId);
    const id = data.id ?? existing?.id ?? `val_${crypto.randomUUID()}`;
    const validation: ValidationRecord = {
      id,
      tenantId,
      patchId,
      ...data,
      createdAt: existing?.createdAt ?? new Date().toISOString(),
    };
    this.data.validations[id] = validation;

    if (data.status === 'passed') {
      patch.status = 'validated';
    } else {
      patch.status = 'rejected';
      // Invalidate any existing active approvals for this patch
      this.invalidateApprovalsForPatch(tenantId, patchId, 'Validation rerun failed or inconclusive');
    }
    this.save();
    return validation;
  }

  getValidation(tenantId: string, id: string): ValidationRecord | null {
    const val = this.data.validations[id];
    if (!val || val.tenantId !== tenantId) return null;
    return val;
  }

  getValidationByPatch(tenantId: string, patchId: string): ValidationRecord | null {
    return Object.values(this.data.validations).find(
      v => v.tenantId === tenantId && v.patchId === patchId,
    ) ?? null;
  }

  // --- Explicit Approvals & Stale Invalidation ---

  approvePatch(
    tenantId: string,
    patchId: string,
    userId: string,
    expectedDiffHash: string,
  ): ApprovalRecord {
    const user = this.getUser(userId);
    if (!user || user.tenantId !== tenantId) {
      throw new Error(`Unauthorized: user ${userId} does not belong to tenant ${tenantId}`);
    }

    const patch = this.getPatch(tenantId, patchId);
    if (!patch) throw new Error(`Patch ${patchId} not found`);

    if (patch.diffHash !== expectedDiffHash) {
      throw new Error(`Diff hash mismatch: cannot approve modified patch. Expected ${patch.diffHash}, got ${expectedDiffHash}`);
    }

    const validation = this.getValidationByPatch(tenantId, patchId);
    if (!validation || validation.status !== 'passed') {
      throw new Error('Cannot approve patch without a verified passing validation');
    }

    // Invalidate prior approvals for this patch
    this.invalidateApprovalsForPatch(tenantId, patchId, 'Superseded by new approval');

    const id = `appr_${crypto.randomUUID()}`;
    const approval: ApprovalRecord = {
      id,
      tenantId,
      patchId,
      approvedByUserId: userId,
      diffHashAtApproval: expectedDiffHash,
      status: 'active',
      approvedAt: new Date().toISOString(),
    };

    this.data.approvals[id] = approval;
    this.save();
    return approval;
  }

  getActiveApproval(tenantId: string, patchId: string): ApprovalRecord | null {
    const patch = this.getPatch(tenantId, patchId);
    if (!patch) return null;

    const approval = Object.values(this.data.approvals).find(
      a => a.tenantId === tenantId && a.patchId === patchId && a.status === 'active',
    );
    if (!approval) return null;

    // Verify diff hash hasn't drifted
    if (approval.diffHashAtApproval !== patch.diffHash) {
      approval.status = 'invalidated';
      approval.invalidatedAt = new Date().toISOString();
      this.save();
      return null;
    }
    return approval;
  }

  invalidateApprovalsForPatch(tenantId: string, patchId: string, reason?: string): void {
    const now = new Date().toISOString();
    for (const app of Object.values(this.data.approvals)) {
      if (app.tenantId === tenantId && app.patchId === patchId && app.status === 'active') {
        app.status = 'invalidated';
        app.invalidatedAt = now;
        if (reason) {
          app.invalidationReason = reason;
        }
      }
    }
    this.save();
  }

  // --- Genuine Pull Request Delivery ---

  savePullRequest(
    tenantId: string,
    data: {
      repositoryId: string;
      findingId: string;
      patchId: string;
      approvalId: string;
      githubPrNumber: number;
      githubPrUrl: string;
      branchName: string;
      commitSha: string;
      isDraft?: boolean;
      isSimulation?: boolean;
      deliveryBlockedReason?: string;
    },
  ): PullRequestRecord {
    // Verify repository exists and belongs to this tenant
    const repo = this.data.repositories[data.repositoryId];
    if (!repo || repo.tenantId !== tenantId) {
      throw new Error(`Repository ${data.repositoryId} not found for tenant ${tenantId}`);
    }

    // Verify finding exists and belongs to this tenant
    const finding = this.data.findings[data.findingId];
    if (!finding || finding.tenantId !== tenantId) {
      throw new Error(`Finding ${data.findingId} not found for tenant ${tenantId}`);
    }

    // Verify patch exists and belongs to this tenant
    const patch = this.data.patches[data.patchId];
    if (!patch || patch.tenantId !== tenantId) {
      throw new Error(`Patch ${data.patchId} not found for tenant ${tenantId}`);
    }

    // Verify approval exists and belongs to this tenant
    const approval = this.data.approvals[data.approvalId];
    if (!approval || approval.tenantId !== tenantId) {
      throw new Error(`Approval ${data.approvalId} not found for tenant ${tenantId}`);
    }

    // Verify immutable parent relationship consistency across parents
    if (finding.repositoryId !== repo.id) {
      throw new Error(`Inconsistent parent relationship: finding ${finding.id} does not belong to repository ${repo.id}`);
    }
    if (patch.findingId !== finding.id) {
      throw new Error(`Inconsistent parent relationship: patch ${patch.id} does not belong to finding ${finding.id}`);
    }
    if (approval.patchId !== patch.id) {
      throw new Error(`Inconsistent parent relationship: approval ${approval.id} does not belong to patch ${patch.id}`);
    }
    if (approval.diffHashAtApproval !== patch.diffHash) {
      throw new Error(`Approval diff hash mismatch: approval was for ${approval.diffHashAtApproval}, but patch is ${patch.diffHash}`);
    }

    // Check if PR for this patch already exists (Duplicate prevention / idempotency)
    const existing = Object.values(this.data.pullRequests).find(
      p => p.tenantId === tenantId && p.patchId === data.patchId,
    );
    if (existing) {
      return existing;
    }

    // Finding may already have a PR from a sibling patch — never persist a second one.
    const findingExisting = this.getPullRequestByFinding(tenantId, data.findingId);
    if (findingExisting && findingExisting.patchId !== data.patchId) {
      throw new PatchPrConflictError({
        findingId: data.findingId,
        requestedPatchId: data.patchId,
        existingPatchId: findingExisting.patchId,
        existingPullRequestId: findingExisting.id,
      });
    }

    if (approval.status !== 'active') {
      throw new Error(`Approval ${approval.id} is not active (current status: ${approval.status})`);
    }

    // Validate durable operation + reservation invariants BEFORE mutating any live state.
    const op = this.data.deliveryOperations?.[data.patchId];
    if (op) {
      if (
        op.tenantId !== tenantId ||
        op.patchId !== data.patchId ||
        op.findingId !== finding.id
      ) {
        throw new DeliveryReservationInvariantError({
          reason: 'operation_ownership_mismatch',
          tenantId,
          patchId: data.patchId,
          actualTenantId: op.tenantId,
          actualPatchId: op.patchId,
        });
      }
    }

    const hasExplicitReservationRef = Boolean(
      op && op.reservationId !== undefined && op.reservationId !== null,
    );
    const opReservationId = hasExplicitReservationRef ? String(op!.reservationId) : null;
    const currentPeriodStartMs = startOfUtcMonth().getTime();
    const allReservations = Object.values(this.data.prQuotaReservations ?? {});
    const reservationsToCommit: PrQuotaReservationRecord[] = [];

    if (opReservationId !== null) {
      const exact = allReservations.find(r => r.id === opReservationId);
      if (!exact) {
        throw new DeliveryReservationInvariantError({
          reason: 'missing_reservation',
          tenantId,
          patchId: data.patchId,
          reservationId: opReservationId,
        });
      }
      if (exact.tenantId !== tenantId) {
        throw new DeliveryReservationInvariantError({
          reason: 'tenant_mismatch',
          tenantId,
          patchId: data.patchId,
          reservationId: opReservationId,
          actualTenantId: exact.tenantId,
          actualPatchId: exact.patchId,
        });
      }
      if (exact.patchId !== data.patchId) {
        throw new DeliveryReservationInvariantError({
          reason: 'patch_mismatch',
          tenantId,
          patchId: data.patchId,
          reservationId: opReservationId,
          actualTenantId: exact.tenantId,
          actualPatchId: exact.patchId,
        });
      }

      // Already-committed exact reservation is an idempotent no-op (preserve committedAt).
      if (exact.status === 'reserved') {
        reservationsToCommit.push(exact);
      }

      // Verified cross-month retry: also commit active current-month retry reservation for same tenant+patch.
      const exactPeriodStartMs = new Date(exact.periodStart).getTime();
      if (exactPeriodStartMs !== currentPeriodStartMs) {
        for (const r of allReservations) {
          if (
            r.id !== exact.id &&
            r.tenantId === tenantId &&
            r.patchId === data.patchId &&
            new Date(r.periodStart).getTime() === currentPeriodStartMs &&
            r.status === 'reserved'
          ) {
            reservationsToCommit.push(r);
          }
        }
      }
    } else {
      // Approved fallback for missing operation or NULL reservation reference: current UTC month only.
      for (const r of allReservations) {
        if (
          r.tenantId === tenantId &&
          r.patchId === data.patchId &&
          new Date(r.periodStart).getTime() === currentPeriodStartMs &&
          r.status === 'reserved'
        ) {
          reservationsToCommit.push(r);
        }
      }
    }

    // Apply all in-memory mutations together only after every invariant check has succeeded.
    approval.status = 'used';

    const id = `pr_${crypto.randomUUID()}`;
    const now = new Date().toISOString();
    const pr: PullRequestRecord = {
      id,
      tenantId,
      ...data,
      status: 'open',
      createdAt: now,
      updatedAt: now,
    };
    this.data.pullRequests[id] = pr;

    finding.status = 'pr_created';

    if (!this.data.prQuotaReservations) this.data.prQuotaReservations = {};
    for (const reservation of reservationsToCommit) {
      reservation.status = 'committed';
      reservation.committedAt = now;
    }

    this.save();
    return pr;
  }

  getPullRequest(tenantId: string, id: string): PullRequestRecord | null {
    const pr = this.data.pullRequests[id];
    if (!pr || pr.tenantId !== tenantId) return null;
    return pr;
  }

  getPullRequestByFinding(tenantId: string, findingId: string): PullRequestRecord | null {
    return Object.values(this.data.pullRequests).find(
      p => p.tenantId === tenantId && p.findingId === findingId,
    ) ?? null;
  }

  getPullRequestByCommitSha(commitSha: string): PullRequestRecord | null {
    return Object.values(this.data.pullRequests).find(
      p => p.commitSha === commitSha,
    ) ?? null;
  }

  updatePullRequestStatus(tenantId: string, id: string, status: 'open' | 'merged' | 'closed'): boolean {
    const pr = this.data.pullRequests[id];
    if (!pr || pr.tenantId !== tenantId) return false;
    pr.status = status;
    this.save();
    return true;
  }

  listPullRequests(tenantId: string, repositoryId?: string): PullRequestRecord[] {
    return Object.values(this.data.pullRequests).filter(
      p => p.tenantId === tenantId && (!repositoryId || p.repositoryId === repositoryId),
    ).sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  }

  // --- Webhook Replay Protection ---

  recordWebhookDelivery(deliveryId: string, event: string, signature: string): boolean {
    if (this.data.webhookDeliveries[deliveryId]) {
      // Already processed -> reject duplicate
      return false;
    }

    const record: WebhookDeliveryRecord = {
      id: `wh_${crypto.randomUUID()}`,
      deliveryId,
      event,
      signature,
      processedAt: new Date().toISOString(),
      status: 'processed',
    };
    this.data.webhookDeliveries[deliveryId] = record;
    this.save();
    return true;
  }

  isWebhookProcessed(deliveryId: string): boolean {
    return Boolean(this.data.webhookDeliveries[deliveryId]);
  }

  getWebhookDelivery(
    deliveryId: string,
  ): { deliveryId: string; event: string; signature: string; status: string } | null {
    const row = this.data.webhookDeliveries[deliveryId];
    if (!row) return null;
    return {
      deliveryId: row.deliveryId,
      event: row.event,
      signature: row.signature,
      status: row.status,
    };
  }

  // --- Package Watch Targets ---

  listWatchTargets(tenantId: string): WatchTargetRecord[] {
    if (!this.data.watchTargets) {
      this.data.watchTargets = {};
    }
    return Object.values(this.data.watchTargets).filter(t => t.tenantId === tenantId);
  }

  getWatchTarget(tenantId: string, packageName: string): WatchTargetRecord | null {
    if (!this.data.watchTargets) {
      this.data.watchTargets = {};
    }
    const key = `${tenantId}:${packageName}`;
    return this.data.watchTargets[key] ?? null;
  }

  saveWatchTarget(
    tenantId: string,
    target: Omit<WatchTargetRecord, 'id' | 'tenantId' | 'createdAt' | 'updatedAt'>,
  ): WatchTargetRecord {
    if (!this.data.watchTargets) {
      this.data.watchTargets = {};
    }
    const key = `${tenantId}:${target.packageName}`;
    const now = new Date().toISOString();
    const existing = this.data.watchTargets[key];
    const record: WatchTargetRecord = {
      id: existing ? existing.id : `wt_${crypto.randomUUID()}`,
      tenantId,
      ...target,
      createdAt: existing ? existing.createdAt : now,
      updatedAt: now,
    };
    this.data.watchTargets[key] = record;
    this.save();
    return record;
  }

  updateWatchTarget(
    tenantId: string,
    packageName: string,
    updates: Partial<WatchTargetRecord>,
  ): WatchTargetRecord | null {
    if (!this.data.watchTargets) {
      this.data.watchTargets = {};
    }
    const key = `${tenantId}:${packageName}`;
    const existing = this.data.watchTargets[key];
    if (!existing) return null;
    const updated: WatchTargetRecord = {
      ...existing,
      ...updates,
      updatedAt: new Date().toISOString(),
    };
    this.data.watchTargets[key] = updated;
    this.save();
    return updated;
  }
  // --- Secure GitHub Installation Onboarding ---

  createOnboardingState(
    tenantId: string,
    userId: string,
    targetAccount?: string,
    ttlMinutes = 15,
  ): InstallationOnboardingState {
    this.maybeReload();
    const user = this.getUser(userId);
    if (!user || user.tenantId !== tenantId) {
      throw new Error(`Unauthorized: user ${userId} does not belong to tenant ${tenantId}`);
    }

    const token = crypto.randomBytes(32).toString('hex');
    const id = `onb_${crypto.randomUUID()}`;
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttlMinutes * 60 * 1000).toISOString();

    if (!this.data.onboardingStates) {
      this.data.onboardingStates = {};
    }

    const state: InstallationOnboardingState = {
      id,
      token,
      tenantId,
      userId,
      targetAccount: targetAccount ? targetAccount.trim() : undefined,
      status: 'pending',
      createdAt: now.toISOString(),
      expiresAt,
    };

    this.data.onboardingStates[token] = state;
    this.save();
    return state;
  }

  getOnboardingState(token: string): InstallationOnboardingState | null {
    this.maybeReload();
    if (!this.data.onboardingStates || !token) return null;
    const state = this.data.onboardingStates[token];
    if (!state) return null;
    if (new Date(state.expiresAt).getTime() < Date.now() && state.status === 'pending') {
      state.status = 'expired';
      this.save();
    }
    return state;
  }

  verifyAndLinkInstallation(
    stateToken: string,
    githubInstallationId: number,
    accountLogin: string,
    accountType: 'User' | 'Organization' = 'User',
  ): InstallationRecord {
    this.maybeReload();
    if (!stateToken || typeof stateToken !== 'string') {
      throw new Error('Missing or invalid onboarding state token');
    }

    const state = this.getOnboardingState(stateToken);
    if (!state) {
      throw new Error('Invalid or unknown onboarding state token');
    }

    if (new Date(state.expiresAt).getTime() < Date.now()) {
      state.status = 'expired';
      this.save();
      throw new Error('Onboarding state token has expired');
    }

    if (state.status !== 'pending') {
      throw new Error(`Onboarding state token has already been consumed (status: ${state.status})`);
    }

    if (state.targetAccount && state.targetAccount.toLowerCase() !== accountLogin.toLowerCase()) {
      throw new Error(`GitHub account mismatch: expected "${state.targetAccount}", got "${accountLogin}"`);
    }

    // Check cross-tenant conflict: cannot link an installation already owned by another tenant
    const existing = this.getInstallationByGithubId(githubInstallationId);
    if (existing && existing.tenantId !== state.tenantId) {
      throw new Error(`GitHub installation ${githubInstallationId} is already linked to another workspace`);
    }

    // Perform atomic save and state consumption
    const inst = this.saveInstallation(state.tenantId, githubInstallationId, accountLogin, accountType);
    state.status = 'completed';
    state.completedAt = new Date().toISOString();
    state.installationId = githubInstallationId;
    this.save();

    return inst;
  }


  createOAuthState(ttlSeconds = 600): { token: string; expiresAt: string; persisted: boolean } {
    this.maybeReload();
    if (!this.data.oauthStates) {
      this.data.oauthStates = {};
    }
    const token = generateOAuthStateToken();
    const stateHash = hashOAuthStateToken(token);
    const expiresAt = oauthStateExpiresAt(ttlSeconds);
    const record: OAuthStateRecord = {
      id: `oauth_${crypto.randomUUID()}`,
      stateHash,
      createdAt: new Date().toISOString(),
      expiresAt,
      status: 'pending',
    };
    this.data.oauthStates[stateHash] = record;
    this.save();
    return { token, expiresAt, persisted: true };
  }

  consumeOAuthState(token: string): boolean {
    this.maybeReload();
    if (!this.data.oauthStates || !token) return false;
    const stateHash = hashOAuthStateToken(token);
    const record = this.data.oauthStates[stateHash];
    if (!record) return false;
    if (record.status !== 'pending') return false;
    if (isOAuthStateExpired(record.expiresAt)) {
      record.status = 'expired';
      this.save();
      return false;
    }
    record.status = 'consumed';
    record.consumedAt = new Date().toISOString();
    this.save();
    return true;
  }

  // --- Distributed Delivery Claims ---

  claimDelivery(
    tenantId: string,
    patchId: string,
    workerId: string,
    ttlSeconds = 180,
  ): boolean {
    this.maybeReload();

    // Verify patch exists and belongs to tenant (read-only; no state mutation before staging).
    const patch = this.getPatch(tenantId, patchId);
    if (!patch) {
      throw new Error(`Patch ${patchId} not found for tenant ${tenantId}`);
    }

    const tenant = this.getTenant(tenantId);
    if (!tenant) {
      throw new Error(`Tenant ${tenantId} not found`);
    }

    // First check if PR for this patch already exists (idempotent; no new quota)
    const existingPr = Object.values(this.data.pullRequests).find(
      p => p.tenantId === tenantId && p.patchId === patchId,
    );
    if (existingPr) {
      return false;
    }

    // Finding already has a PR (possibly from a sibling patch) — refuse claim.
    const findingPr = this.getPullRequestByFinding(tenantId, patch.findingId);
    if (findingPr) {
      return false;
    }

    const now = Date.now();
    const rawOwnOp = this.data.deliveryOperations?.[patchId];
    const readOwnOp = rawOwnOp && rawOwnOp.tenantId === tenantId ? rawOwnOp : null;

    // Option 3A: terminal delivery operations cannot acquire a new delivery claim or reservation.
    if (readOwnOp && isTerminalDeliveryOperationStatus(readOwnOp.status)) {
      return false;
    }

    // H2 (parity with PostgreSQL): check live own/sibling delivery_operation leases
    // BEFORE any expired-claim recovery so probing workers never mutate active leases/claims.
    if (this.hasLiveDeliveryOperationLease(tenantId, patchId, now)) {
      return false;
    }
    const siblingLiveLease = this.findSiblingLiveDeliveryOperationLease(
      tenantId,
      patch.findingId,
      patchId,
      now,
    );
    if (siblingLiveLease) {
      return false;
    }

    // Deep-cloned mutation staging across all mutable delivery collections so early returns,
    // QuotaExceededError, DeliveryReservationInvariantError, or save() failures leave
    // original in-memory collections and nested object properties completely unmodified.
    const stagedClaims: Record<string, DeliveryClaimRecord> = structuredClone(
      this.data.deliveryClaims ?? {},
    );
    const stagedReservations: Record<string, PrQuotaReservationRecord> = structuredClone(
      this.data.prQuotaReservations ?? {},
    );
    const stagedOps: Record<string, DeliveryOperationRecord> | undefined =
      this.data.deliveryOperations ? structuredClone(this.data.deliveryOperations) : undefined;
    const rawStagedOwnOp = stagedOps?.[patchId];
    const ownOp = rawStagedOwnOp && rawStagedOwnOp.tenantId === tenantId ? rawStagedOwnOp : null;

    // Recover expired-but-still-active claims for this finding on staged state (and free quota).
    for (const claim of Object.values(stagedClaims)) {
      if (claim.tenantId !== tenantId || claim.status !== 'active') continue;
      const claimFindingId =
        claim.findingId || this.getPatch(tenantId, claim.patchId)?.findingId;
      if (claimFindingId !== patch.findingId) continue;
      if (new Date(claim.expiresAt).getTime() <= now) {
        claim.status = 'released';
        // Do not release quota solely because claim TTL expired while a retaining
        // delivery operation still exists for this patch (M5 full semantics).
        if (!this.hasQuotaRetainingDeliveryOperation(tenantId, claim.patchId, stagedOps)) {
          for (const reservation of Object.values(stagedReservations)) {
            if (
              reservation.tenantId === tenantId &&
              reservation.patchId === claim.patchId &&
              reservation.status === 'reserved'
            ) {
              reservation.status = 'released';
            }
          }
        }
      }
    }

    const existingClaim = stagedClaims[patchId];
    if (existingClaim && existingClaim.status === 'active') {
      const expiresAt = new Date(existingClaim.expiresAt).getTime();
      if (expiresAt > now) {
        return false;
      }
    }

    // Sibling patch on the same finding already holds an unexpired active claim — refuse.
    for (const claim of Object.values(stagedClaims)) {
      if (claim.patchId === patchId) continue;
      if (claim.tenantId !== tenantId || claim.status !== 'active') continue;
      if (new Date(claim.expiresAt).getTime() <= now) continue;
      const claimFindingId =
        claim.findingId || this.getPatch(tenantId, claim.patchId)?.findingId;
      if (claimFindingId === patch.findingId) {
        return false;
      }
    }

    // Strict UTC month isolation + reservation eligibility classification.
    const periodStartDate = startOfUtcMonth(new Date(now));
    const periodStart = periodStartDate.toISOString();
    const limit = monthlyPrQuotaForPlan(tenant.plan);

    const allReservations = Object.values(stagedReservations);
    const linkedRaw = ownOp?.reservationId
      ? allReservations.find(r => r.id === ownOp.reservationId) ?? null
      : null;
    const patchReservations = allReservations.filter(
      r => r.tenantId === tenantId && r.patchId === patchId,
    );
    const hasReservationHistory = patchReservations.length > 0;
    const hasCommittedReservation = patchReservations.some(r => r.status === 'committed');

    const eligibility = classifyDeliveryQuotaEligibility({
      tenantId,
      patchId,
      currentPeriodStart: periodStart,
      operation: ownOp
        ? {
            status: ownOp.status,
            reservationId: ownOp.reservationId,
            periodStart: ownOp.periodStart,
          }
        : null,
      linkedReservation: linkedRaw
        ? {
            id: linkedRaw.id,
            tenantId: linkedRaw.tenantId,
            patchId: linkedRaw.patchId,
            periodStart: linkedRaw.periodStart,
            status: linkedRaw.status,
          }
        : null,
      hasReservationHistory,
      hasCommittedReservation,
      reservationTableAvailable: true,
    });

    if (eligibility.decision === 'terminal_operation') {
      return false;
    }
    if (eligibility.decision === 'fail_closed_invariant') {
      throw new DeliveryReservationInvariantError({
        reason: eligibility.reason,
        tenantId,
        patchId,
        reservationId: eligibility.reservationId,
        actualTenantId: eligibility.actualTenantId,
        actualPatchId: eligibility.actualPatchId,
        message: eligibility.message,
      });
    }

    // Sweep expired non-retaining reservations across ALL periods on staged state (M5 retain semantics).
    for (const reservation of Object.values(stagedReservations)) {
      if (
        reservation.tenantId === tenantId &&
        reservation.status === 'reserved' &&
        new Date(reservation.expiresAt).getTime() <= now
      ) {
        if (this.hasQuotaRetainingDeliveryOperation(tenantId, reservation.patchId, stagedOps)) {
          continue;
        }
        reservation.status = 'released';
      }
    }

    if (
      Number.isFinite(limit) &&
      eligibility.decision === 'require_fresh_current_month'
    ) {
      const used = this.countMonthlyPullRequestsUnlocked(
        tenantId,
        periodStartDate,
        stagedReservations,
        stagedOps,
      );
      const held = this.countHeldReservationsUnlocked(
        tenantId,
        periodStart,
        now,
        patchId,
        stagedReservations,
        stagedOps,
      );
      if (used + held >= limit) {
        throw new QuotaExceededError(
          (tenant.plan as TenantPlan) || 'developer',
          used + held,
          limit,
        );
      }
    }

    const id = `claim_${crypto.randomUUID()}`;
    const claimedAt = new Date(now).toISOString();
    const expiresAt = new Date(now + ttlSeconds * 1000).toISOString();

    const claim: DeliveryClaimRecord = {
      id,
      tenantId,
      patchId,
      findingId: patch.findingId,
      workerId,
      claimedAt,
      expiresAt,
      status: 'active',
    };

    stagedClaims[patchId] = claim;

    if (eligibility.decision === 'reuse_reserved') {
      // Reuse exact owned reservation (same-month or prior-month): update worker ownership
      // and monotonically extend TTL; never create a duplicate current-month reservation.
      const target = Object.values(stagedReservations).find(
        r =>
          r.id === eligibility.reservationId &&
          r.tenantId === tenantId &&
          r.patchId === patchId &&
          r.status === 'reserved',
      );
      if (!target) {
        throw new DeliveryReservationInvariantError({
          reason: 'missing_reservation',
          tenantId,
          patchId,
          reservationId: eligibility.reservationId,
        });
      }
      target.workerId = workerId;
      const existingExpMs = target.expiresAt ? new Date(target.expiresAt).getTime() : Number.NaN;
      const targetExpMs = now + ttlSeconds * 1000;
      if (!Number.isFinite(existingExpMs) || targetExpMs > existingExpMs) {
        target.expiresAt = expiresAt;
      }
    } else if (eligibility.decision === 'reuse_prior_unlimited_period') {
      // Preserve originating prior-month unlimited billing period; do not create Month M reservation.
    } else if (eligibility.decision === 'require_fresh_current_month') {
      if (Number.isFinite(limit)) {
        const reservationKey = `${patchId}:${periodStart}`;
        const existingReservation = stagedReservations[reservationKey];
        if (existingReservation && existingReservation.status === 'committed') {
          throw new DeliveryReservationInvariantError({
            reason: 'operation_ownership_mismatch',
            tenantId,
            patchId,
            reservationId: existingReservation.id,
            message: `Quota reservation ${existingReservation.id} for patch ${patchId} is already committed`,
          });
        }
        const newReservation: PrQuotaReservationRecord = {
          id: existingReservation?.id || `qres_${crypto.randomUUID()}`,
          tenantId,
          patchId,
          periodStart,
          status: 'reserved',
          workerId,
          createdAt: claimedAt,
          expiresAt,
        };
        stagedReservations[reservationKey] = newReservation;
        if (eligibility.rebindOperation && ownOp) {
          ownOp.reservationId = newReservation.id;
          ownOp.periodStart = periodStart;
          ownOp.updatedAt = claimedAt;
        }
      } else if (
        eligibility.rebindOperation &&
        ownOp &&
        eligibility.reason === 'released_reservation'
      ) {
        ownOp.reservationId = undefined;
        ownOp.periodStart = periodStart;
        ownOp.updatedAt = claimedAt;
      }
    }

    // Single synchronous commit point; if persistence fails, restore original untouched
    // map references (zero mutations occurred on those originals).
    const prevClaims = this.data.deliveryClaims;
    const prevReservations = this.data.prQuotaReservations;
    const prevOps = this.data.deliveryOperations;
    try {
      this.data.deliveryClaims = stagedClaims;
      this.data.prQuotaReservations = stagedReservations;
      if (stagedOps !== undefined) {
        this.data.deliveryOperations = stagedOps;
      }
      this.save();
    } catch (saveErr) {
      this.data.deliveryClaims = prevClaims;
      this.data.prQuotaReservations = prevReservations;
      this.data.deliveryOperations = prevOps;
      throw saveErr;
    }
    return true;
  }

  releaseDeliveryClaim(
    tenantId: string,
    patchId: string,
    status: 'released' | 'completed',
    expectedWorkerId?: string,
  ): void {
    // Mandatory worker-ownership fence: missing/blank expectedWorkerId fails closed (no-op).
    const normalizedExpectedWorkerId = expectedWorkerId?.trim();
    if (!normalizedExpectedWorkerId) {
      return;
    }

    this.maybeReload();
    if (!this.data.deliveryClaims) return;
    const claim = this.data.deliveryClaims[patchId];
    let mutated = false;

    if (claim && claim.tenantId === tenantId) {
      if (claim.workerId !== normalizedExpectedWorkerId) {
        // Ownership belongs to another worker (active, completed, or released):
        // never release or mutate their claim or reservation.
        return;
      }
      if (status === 'released' && claim.status === 'completed') {
        // Never downgrade a completed claim back to released.
        return;
      }
      if (claim.status !== status) {
        claim.status = status;
        mutated = true;
      }
    }

    if (
      status === 'released' &&
      this.data.prQuotaReservations &&
      !this.hasQuotaRetainingDeliveryOperation(tenantId, patchId)
    ) {
      for (const reservation of Object.values(this.data.prQuotaReservations)) {
        if (
          reservation.tenantId === tenantId &&
          reservation.patchId === patchId &&
          reservation.status === 'reserved' &&
          reservation.workerId === normalizedExpectedWorkerId
        ) {
          reservation.status = 'released';
          mutated = true;
        }
      }
    }

    if (mutated) {
      this.save();
    }
  }

  getDeliveryClaim(tenantId: string, patchId: string): DeliveryClaimRecord | null {
    this.maybeReload();
    if (!this.data.deliveryClaims) return null;
    if (!tenantId || typeof tenantId !== 'string' || tenantId.trim() === '' || tenantId.includes('\0')) {
      return null;
    }
    const claim = this.data.deliveryClaims[patchId];
    if (!claim || claim.tenantId !== tenantId) return null;
    return claim;
  }

  // --- Durable delivery operations (S5.1) ---

  private ensureDeliveryOperationsMap(): Record<string, DeliveryOperationRecord> {
    if (!this.data.deliveryOperations) {
      this.data.deliveryOperations = {};
    }
    return this.data.deliveryOperations;
  }

  private hasQuotaRetainingDeliveryOperation(
    tenantId: string,
    patchId: string,
    opsMap: Record<string, DeliveryOperationRecord> | undefined = this.data.deliveryOperations,
  ): boolean {
    const ops = opsMap;
    if (!ops) return false;
    const op = ops[patchId];
    return Boolean(op && op.tenantId === tenantId && shouldRetainQuotaAgainstDeliveryOperation(op));
  }

  private hasLiveDeliveryOperationLease(
    tenantId: string,
    patchId: string,
    now = Date.now(),
  ): boolean {
    const op = this.data.deliveryOperations?.[patchId];
    if (!op || op.tenantId !== tenantId) return false;
    if (isTerminalDeliveryOperationStatus(op.status)) return false;
    if (!op.leaseExpiresAt) return false;
    return new Date(op.leaseExpiresAt).getTime() > now;
  }

  private findSiblingLiveDeliveryOperationLease(
    tenantId: string,
    findingId: string,
    excludePatchId: string,
    now = Date.now(),
  ): boolean {
    const ops = this.data.deliveryOperations;
    if (!ops) return false;
    for (const op of Object.values(ops)) {
      if (op.tenantId !== tenantId || op.findingId !== findingId) continue;
      if (op.patchId === excludePatchId) continue;
      if (isTerminalDeliveryOperationStatus(op.status)) continue;
      if (!op.leaseExpiresAt) continue;
      if (new Date(op.leaseExpiresAt).getTime() > now) return true;
    }
    return false;
  }

  /** Extend claim expiry to at least the given ISO timestamp (H2 claim/lease coupling). */
  private extendDeliveryClaimExpiryJson(
    tenantId: string,
    patchId: string,
    leaseExpiresAtIso: string,
  ): void {
    if (!this.data.deliveryClaims) return;
    const claim = this.data.deliveryClaims[patchId];
    if (!claim || claim.tenantId !== tenantId) return;
    if (claim.status !== 'active') return;
    const current = new Date(claim.expiresAt).getTime();
    const target = new Date(leaseExpiresAtIso).getTime();
    if (target > current) {
      claim.expiresAt = leaseExpiresAtIso;
    }
  }

  private extendLinkedQuotaReservationJson(
    tenantId: string,
    patchId: string,
    extendSeconds: number,
    reservationId?: string,
    periodStart?: string,
  ): void {
    if (!this.data.prQuotaReservations || extendSeconds <= 0) return;
    const targetMs = Date.now() + extendSeconds * 1000;
    const targetIso = new Date(targetMs).toISOString();
    const applyMonotonicExpiry = (reservation: PrQuotaReservationRecord) => {
      const existingMs = reservation.expiresAt
        ? new Date(reservation.expiresAt).getTime()
        : Number.NaN;
      if (!Number.isFinite(existingMs) || targetMs > existingMs) {
        reservation.expiresAt = targetIso;
      }
    };

    if (reservationId) {
      // Exact ownership scope: require matching id, tenantId, patchId, and reserved status; never fall back.
      const exact = Object.values(this.data.prQuotaReservations).find(
        (r) =>
          r.id === reservationId &&
          r.tenantId === tenantId &&
          r.patchId === patchId &&
          r.status === 'reserved',
      );
      if (exact) {
        applyMonotonicExpiry(exact);
      }
      return;
    }

    for (const reservation of Object.values(this.data.prQuotaReservations)) {
      if (
        reservation.tenantId !== tenantId ||
        reservation.patchId !== patchId ||
        reservation.status !== 'reserved'
      ) {
        continue;
      }
      if (periodStart && reservation.periodStart !== periodStart) continue;
      applyMonotonicExpiry(reservation);
    }
  }

  getDeliveryOperation(tenantId: string, patchId: string): DeliveryOperationRecord | null {
    this.maybeReload();
    if (!tenantId || typeof tenantId !== 'string' || tenantId.trim() === '' || tenantId.includes('\0')) {
      return null;
    }
    const ops = this.ensureDeliveryOperationsMap();
    const op = ops[patchId];
    if (!op || op.tenantId !== tenantId) return null;
    return { ...op };
  }

  ensureDeliveryOperation(input: EnsureDeliveryOperationInput): DeliveryOperationRecord {
    this.maybeReload();
    const { tenantId, patchId, branchName } = input;
    if (!tenantId?.trim() || tenantId.includes('\0')) {
      throw new Error('Unauthorized: invalid tenant id');
    }
    if (!branchName?.trim()) {
      throw new Error('branchName is required for delivery operation');
    }

    const tenant = this.getTenant(tenantId);
    if (!tenant) throw new Error(`Tenant ${tenantId} not found`);

    const patch = this.getPatch(tenantId, patchId);
    if (!patch) throw new Error(`Patch ${patchId} not found for tenant ${tenantId}`);

    const finding = this.getFinding(tenantId, patch.findingId);
    if (!finding) throw new Error(`Finding ${patch.findingId} not found for tenant ${tenantId}`);

    const ops = this.ensureDeliveryOperationsMap();
    const existing = ops[patchId];
    if (existing) {
      if (existing.tenantId !== tenantId) {
        throw new Error(`Delivery operation tenant mismatch for patch ${patchId}`);
      }
      return { ...existing };
    }

    for (const op of Object.values(ops)) {
      if (op.tenantId !== tenantId) continue;
      if (op.findingId !== patch.findingId) continue;
      if (op.patchId === patchId) continue;
      // Non-terminal ops for the finding conflict (partial unique parity with 007).
      if (
        op.status !== 'local_persisted' &&
        op.status !== 'failed_terminal' &&
        op.status !== 'unresolved_manual_review'
      ) {
        throw new DeliveryOperationConflictError(patch.findingId, patchId, op.patchId);
      }
    }

    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const leaseSeconds = input.leaseSeconds ?? 0;
    const leaseExpiresAt =
      input.workerId && leaseSeconds > 0
        ? new Date(now + leaseSeconds * 1000).toISOString()
        : undefined;

    const record = defaultDeliveryOperationRecord({
      ...input,
      id: `dop_${crypto.randomUUID()}`,
      findingId: patch.findingId,
      repositoryId: finding.repositoryId,
      nowIso,
      leaseExpiresAt,
    });

    // Prefer linking to newest existing reserved quota for this patch when present.
    if (!record.reservationId && this.data.prQuotaReservations) {
      const reserved = Object.values(this.data.prQuotaReservations)
        .filter(
          (r) =>
            r.tenantId === tenantId &&
            r.patchId === patchId &&
            r.status === 'reserved',
        )
        .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())[0];
      if (reserved) {
        record.reservationId = reserved.id;
        record.periodStart = startOfUtcMonth(new Date(reserved.periodStart)).toISOString();
      }
    }
    if (!record.periodStart) {
      record.periodStart = startOfUtcMonth(new Date(now)).toISOString();
    }

    ops[patchId] = record;
    this.save();
    return { ...record };
  }

  acquireDeliveryOperationLease(
    input: AcquireDeliveryOperationLeaseInput,
  ): DeliveryOperationRecord {
    this.maybeReload();
    const { tenantId, patchId, workerId } = input;
    const leaseSeconds = input.leaseSeconds ?? 120;
    const ops = this.ensureDeliveryOperationsMap();
    const op = ops[patchId];
    if (!op || op.tenantId !== tenantId) {
      throw new Error(`Delivery operation not found for patch ${patchId}`);
    }
    if (isTerminalDeliveryOperationStatus(op.status)) {
      throw new DeliveryOperationTransitionError(op.status, op.status);
    }

    const now = Date.now();
    const leaseExpiry = op.leaseExpiresAt ? new Date(op.leaseExpiresAt).getTime() : 0;
    if (op.workerId && op.workerId !== workerId && leaseExpiry > now) {
      throw new DeliveryOperationLeaseError(patchId, op.workerId);
    }

    op.workerId = workerId;
    op.leaseExpiresAt = new Date(now + leaseSeconds * 1000).toISOString();
    op.updatedAt = new Date(now).toISOString();

    this.extendDeliveryClaimExpiryJson(tenantId, patchId, op.leaseExpiresAt);

    if (isDeliveryOperationRecoverable(op.status)) {
      const extend = input.reservationExtendSeconds ?? leaseSeconds;
      this.extendLinkedQuotaReservationJson(
        tenantId,
        patchId,
        extend,
        op.reservationId,
        op.periodStart,
      );
    }

    this.save();
    return { ...op };
  }

  transitionDeliveryOperation(
    input: TransitionDeliveryOperationInput,
  ): DeliveryOperationRecord {
    this.maybeReload();
    const { tenantId, patchId, workerId, fromStatus, toStatus } = input;
    const requireLease = input.requireLease !== false;
    const ops = this.ensureDeliveryOperationsMap();
    const op = ops[patchId];
    if (!op || op.tenantId !== tenantId) {
      throw new Error(`Delivery operation not found for patch ${patchId}`);
    }
    // Validate terminal state, expected status, state-machine transition, and lease
    // against the live operation before any mutation or persistence.
    if (isTerminalDeliveryOperationStatus(op.status)) {
      throw new DeliveryOperationTransitionError(op.status, toStatus);
    }
    if (op.status !== fromStatus) {
      throw new DeliveryOperationTransitionError(op.status, toStatus);
    }
    assertValidDeliveryOperationTransition(fromStatus, toStatus);

    const now = Date.now();
    if (requireLease) {
      const leaseExpiry = op.leaseExpiresAt ? new Date(op.leaseExpiresAt).getTime() : 0;
      if (!op.workerId || op.workerId !== workerId || leaseExpiry <= now) {
        throw new DeliveryOperationLeaseError(patchId, op.workerId);
      }
    }

    const enteringTerminal = isTerminalDeliveryOperationStatus(toStatus);
    op.status = toStatus;
    if (input.expectedCommitSha !== undefined) op.expectedCommitSha = input.expectedCommitSha;
    if (input.commitSha !== undefined) op.commitSha = input.commitSha;
    if (input.githubPrNumber !== undefined) op.githubPrNumber = input.githubPrNumber;
    if (input.githubPrUrl !== undefined) op.githubPrUrl = input.githubPrUrl;
    if (input.githubRequestPhase !== undefined) op.githubRequestPhase = input.githubRequestPhase;
    if (input.reconcileStatus !== undefined) op.reconcileStatus = input.reconcileStatus;
    if (input.lastError !== undefined) op.lastError = input.lastError ?? undefined;
    if (input.lastErrorCode !== undefined) op.lastErrorCode = input.lastErrorCode ?? undefined;
    if (input.nextRetryAt !== undefined) op.nextRetryAt = input.nextRetryAt ?? undefined;
    if (input.reservationId !== undefined) op.reservationId = input.reservationId;
    if (input.periodStart !== undefined) op.periodStart = input.periodStart;
    if (input.githubInstallationId !== undefined) {
      op.githubInstallationId = input.githubInstallationId;
    }
    if (input.incrementAttempt) op.attemptCount += 1;
    if (input.incrementReconcileAttempt) op.reconcileAttemptCount += 1;
    if (enteringTerminal) {
      op.workerId = undefined;
      op.leaseExpiresAt = undefined;
    }
    op.updatedAt = new Date(now).toISOString();

    if (!enteringTerminal && op.leaseExpiresAt) {
      this.extendDeliveryClaimExpiryJson(tenantId, patchId, op.leaseExpiresAt);
    }

    if (!enteringTerminal && isDeliveryOperationRecoverable(toStatus)) {
      const extend = input.reservationExtendSeconds ?? 120;
      this.extendLinkedQuotaReservationJson(
        tenantId,
        patchId,
        extend,
        op.reservationId,
        op.periodStart,
      );
    }

    this.save();
    return { ...op };
  }

  /**
   * Atomic create-intent CAS (H2). Only ok:true authorizes GitHub PR POST.
   * Lock order (JSON single-process): op row mutate under in-memory exclusive access;
   * mirrors PG order tenant→finding→op→claim/reservation conceptually.
   */
  beginCreatingPrPhase(input: BeginCreatingPrPhaseInput): BeginCreatingPrPhaseResult {
    this.maybeReload();
    const { tenantId, patchId, workerId } = input;
    const leaseSeconds = input.leaseSeconds ?? 180;
    const ops = this.ensureDeliveryOperationsMap();
    const op = ops[patchId];
    if (!op || op.tenantId !== tenantId) {
      return { ok: false, reason: 'not_found' };
    }

    const now = Date.now();
    const leaseExpiry = op.leaseExpiresAt ? new Date(op.leaseExpiresAt).getTime() : 0;
    if (!op.workerId || op.workerId !== workerId || leaseExpiry <= now) {
      return {
        ok: false,
        reason: 'lease_lost',
        operation: { ...op },
        holderWorkerId: op.workerId,
      };
    }

    if (op.githubPrNumber != null) {
      return { ok: false, reason: 'pr_number_present', operation: { ...op } };
    }
    if (op.githubRequestPhase === 'creating_pr') {
      return { ok: false, reason: 'already_creating_pr', operation: { ...op } };
    }
    if (!(CREATING_PR_ELIGIBLE_STATUSES as readonly string[]).includes(op.status)) {
      return { ok: false, reason: 'ineligible_status', operation: { ...op } };
    }

    op.githubRequestPhase = 'creating_pr';
    op.leaseExpiresAt = new Date(now + leaseSeconds * 1000).toISOString();
    op.updatedAt = new Date(now).toISOString();
    this.extendDeliveryClaimExpiryJson(tenantId, patchId, op.leaseExpiresAt);

    const extend = input.reservationExtendSeconds ?? leaseSeconds;
    this.extendLinkedQuotaReservationJson(
      tenantId,
      patchId,
      extend,
      op.reservationId,
      op.periodStart,
    );

    this.save();
    return { ok: true, operation: { ...op } };
  }

  releaseQuotaForFailedTerminalOperation(tenantId: string, patchId: string): void {
    this.maybeReload();
    const ops = this.ensureDeliveryOperationsMap();
    const op = ops[patchId];
    if (!op || op.tenantId !== tenantId) {
      throw new Error(`Delivery operation not found for patch ${patchId}`);
    }
    if (op.status !== 'failed_terminal') {
      throw new Error(
        `Cannot release quota: delivery operation status is ${op.status}, expected failed_terminal`,
      );
    }
    // M4/M5: full retain semantics — failed_terminal alone does not prove remote PR absence.
    if (shouldRetainQuotaAgainstDeliveryOperation(op)) {
      if (op.githubPrNumber != null) {
        throw new Error(
          'Cannot release quota: delivery operation records a GitHub PR number; hold until reconcile',
        );
      }
      if (op.githubRequestPhase === 'creating_pr') {
        throw new Error(
          'Cannot release quota: GitHub create phase is still creating_pr; remote outcome unproven',
        );
      }
      if (op.reconcileStatus === 'inconclusive') {
        throw new Error(
          'Cannot release quota: reconcile status is inconclusive; remote outcome unproven',
        );
      }
      throw new Error(
        'Cannot release quota: delivery operation still requires reservation retention',
      );
    }
    if (!this.data.prQuotaReservations) {
      this.save();
      return;
    }
    for (const reservation of Object.values(this.data.prQuotaReservations)) {
      if (
        reservation.tenantId === tenantId &&
        reservation.patchId === patchId &&
        reservation.status === 'reserved'
      ) {
        reservation.status = 'released';
      }
    }
    this.save();
  }

  saveScanResult(tenantId: string, repositoryId: string, result: RepositoryScanResult): void {
    this.maybeReload();
    const repo = this.getRepository(tenantId, repositoryId);
    if (!repo) {
      throw new Error(`Repository ${repositoryId} not found for tenant ${tenantId}`);
    }
    if (!this.data.scanResults) {
      this.data.scanResults = {};
    }
    const key = `${tenantId}:${repositoryId}`;
    this.data.scanResults[key] = result;
    this.save();
  }

  getLatestScanResult(tenantId: string, repositoryId: string): RepositoryScanResult | null {
    this.maybeReload();
    if (!this.data.scanResults) return null;
    const key = `${tenantId}:${repositoryId}`;
    return this.data.scanResults[key] ?? null;
  }
}
