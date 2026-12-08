import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import os from 'os';
import { Pool, PoolConfig } from 'pg';
import {
  Tenant,
  User,
  Session,
  InstallationRecord,
  RepositoryRecord,
  JobRecord,
  JobStatus,
  JobType,
  FindingRecord,
  PatchRecord,
  ValidationRecord,
  ApprovalRecord,
  PullRequestRecord,
  WatchTargetRecord,
  InstallationOnboardingState,
  DeliveryClaimRecord,
  RepositoryScanResult,
} from '@patchversion/shared';
import { IPersistenceStore } from './store-interface';
import { parseRequiredTenantId } from '../sandbox/execution-provider';
import {
  runMigrations,
  getMigrationStatus,
  verifySchemaIntegrity,
  type MigrationReport,
  type MigrationStatusReport,
  type SchemaIntegrityReport,
} from './migration-runner';
import {
  generateOAuthStateToken,
  hashOAuthStateToken,
  isOAuthStateExpired,
  oauthStateExpiresAt,
} from '../github/oauth-security';
import {
  PatchPrConflictError,
  DeliveryReservationInvariantError,
} from '../jobs/delivery-errors';
import {
  QuotaExceededError,
  monthlyPrQuotaForPlan,
  startOfUtcMonth,
  nextUtcMonthStart,
  classifyDeliveryQuotaEligibility,
  type ActivePatchQuotaReservation,
  type DeliveryClaimSnapshot,
  type DeliveryOperationQuotaSnapshot,
  type DeliveryQuotaState,
  type MonthlyQuotaUsage,
  type TenantPlan,
} from '../billing/quota';
import type { DeliveryOperationRecord, DeliveryOperationStatus } from '@patchversion/shared';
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
  SQL_NON_TERMINAL_DELIVERY_OPERATION_STATUS,
  SQL_RETAIN_QUOTA_AGAINST_DELIVERY_OPERATION,
  assertValidDeliveryOperationTransition,
  deliveryOperationIdempotencyKey,
  isDeliveryOperationRecoverable,
  isTerminalDeliveryOperationStatus,
  shouldRetainQuotaAgainstDeliveryOperation,
} from './delivery-operation';
import {
  JobLeaseError,
  JobTransitionError,
  assertValidJobWorkerId,
  calculateJobRetryDelayMs,
} from './job-queue';

/**
 * True only for expected delivery_claims uniqueness races (23505 on claim indexes).
 * Other unique violations and all non-uniqueness errors must propagate.
 */
function isDeliveryClaimUniquenessViolation(err: unknown): boolean {
  const pg = err as { code?: string; constraint?: string; detail?: string; message?: string };
  if (pg?.code !== '23505') {
    return false;
  }
  const constraint = String(pg.constraint || '');
  if (
    constraint === 'uq_delivery_claims_active_finding' ||
    constraint === 'delivery_claims_patch_id_key' ||
    /delivery_claims_patch_id/i.test(constraint)
  ) {
    return true;
  }
  // Fallback when driver omits constraint name: only accept delivery_claims uniqueness hints.
  const haystack = `${constraint} ${pg.detail || ''} ${pg.message || ''}`;
  return /delivery_claims/i.test(haystack) && /patch_id|finding_id|uq_delivery_claims_active_finding/i.test(haystack);
}

/**
 * True strictly for PostgreSQL undefined_table (42P01) on the expected pre-006 table.
 * Never matches DeliveryReservationInvariantError or missing rows in existing tables.
 */
function isUndefinedTableError(err: unknown, expectedTable: string): boolean {
  if (err instanceof DeliveryReservationInvariantError) {
    return false;
  }
  const pgCode = (err as { code?: string })?.code;
  if (pgCode !== '42P01') {
    return false;
  }
  const msg =
    err instanceof Error
      ? err.message
      : String((err as { message?: unknown })?.message ?? '');
  return !msg || msg.toLowerCase().includes(expectedTable.toLowerCase());
}

export interface PostgresStoreConfig {
  connectionString?: string;
  pool?: Pool;
  poolConfig?: PoolConfig;
  schema?: string;
}

/**
 * Production-ready PostgreSQL persistent store for TryPatchBay.
 * Provides distributed multi-tenant isolation, ACID transaction boundaries,
 * foreign key integrity, and row-level concurrency protection.
 */
export class PostgresStore implements IPersistenceStore {
  private pool: Pool;

  constructor(config?: PostgresStoreConfig) {
    if (config?.pool) {
      this.pool = config.pool;
      if (config.schema) {
        this.pool.on('connect', (client) => {
          client.query(`SET search_path TO ${config.schema}, public;`);
        });
      }
      return;
    }
    const connectionString =
      config?.connectionString ||
      process.env.DATABASE_URL ||
      process.env.POSTGRES_URL ||
      'postgres://postgres:postgres@localhost:5432/patchversion';

    this.pool = new Pool({
      connectionString,
      max: 10,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 5000,
      ...config?.poolConfig,
    });
    if (config?.schema) {
      this.pool.on('connect', (client) => {
        client.query(`SET search_path TO ${config.schema}, public;`);
      });
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  getDataDir(): string {
    if (process.env.PATCHVERSION_STATE_DIR) {
      return process.env.PATCHVERSION_STATE_DIR;
    }
    if (process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME) {
      return path.join(os.tmpdir(), '.patchversion-state');
    }
    return path.join(process.cwd(), '.patchversion-state');
  }

  async query<T = unknown>(text: string, params: unknown[] = []): Promise<T[]> {
    const res = await this.pool.query(text, params);
    return res.rows as T[];
  }

  /**
   * Executes all pending versioned SQL migrations using transactional advisory locks.
   */
  async runMigrations(customDir?: string): Promise<MigrationReport> {
    return runMigrations(this.pool, customDir);
  }

  /**
   * Retrieves the current migration status and lists any pending migrations.
   */
  async getMigrationStatus(customDir?: string): Promise<MigrationStatusReport> {
    return getMigrationStatus(this.pool, customDir);
  }

  /**
   * Verifies that all expected canonical tables exist and schema_migrations is populated.
   */
  async verifySchemaHealth(targetSchema = 'public'): Promise<SchemaIntegrityReport> {
    return verifySchemaIntegrity(this.pool, targetSchema);
  }

  /**
   * Initializes database tables and indexes from versioned migrations.
   */
  async initSchema(schemaPath?: string): Promise<void> {
    if (schemaPath) {
      const ddl = fs.readFileSync(/*turbopackIgnore: true*/ schemaPath, 'utf8');
      await this.pool.query(ddl);
      return;
    }
    await this.runMigrations();
  }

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

  // --- Tenants & Users ---

  async createTenant(name: string, id?: string): Promise<Tenant> {
    const tenantId = id || `tenant_${crypto.randomUUID()}`;
    const now = new Date().toISOString();
    try {
      await this.pool.query(
        'INSERT INTO tenants (id, name, plan, created_at) VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO NOTHING',
        [tenantId, name, 'developer', now],
      );
    } catch (err) {
      // Pre-billing schema fallback
      if (!(err instanceof Error) || !/column .*plan|does not exist/i.test(err.message)) {
        throw err;
      }
      await this.pool.query(
        'INSERT INTO tenants (id, name, created_at) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING',
        [tenantId, name, now],
      );
    }
    return { id: tenantId, name, plan: 'developer', createdAt: now };
  }

  async getTenantBySubscriptionId(subscriptionId: string): Promise<Tenant | null> {
    const trimmed = (subscriptionId || '').trim();
    if (!trimmed) return null;
    try {
      const rows = await this.query<{
        id: string;
        name: string;
        plan?: string;
        subscription_id?: string;
        subscription_status?: string;
        billing_updated_at?: string;
        created_at: string;
      }>(
        'SELECT id, name, plan, subscription_id, subscription_status, billing_updated_at, created_at FROM tenants WHERE subscription_id = $1 LIMIT 1',
        [trimmed],
      );
      if (!rows[0]) return null;
      return {
        id: rows[0].id,
        name: rows[0].name,
        plan: (rows[0].plan as Tenant['plan']) || 'developer',
        subscriptionId: rows[0].subscription_id || undefined,
        subscriptionStatus: rows[0].subscription_status || undefined,
        billingUpdatedAt: rows[0].billing_updated_at || undefined,
        createdAt: rows[0].created_at,
      };
    } catch (err) {
      if (err instanceof Error && /column .*subscription_id|does not exist/i.test(err.message)) {
        return null;
      }
      throw err;
    }
  }

  async getTenant(id: string): Promise<Tenant | null> {
    try {
      const rows = await this.query<{
        id: string;
        name: string;
        plan?: string;
        subscription_id?: string;
        subscription_status?: string;
        billing_updated_at?: string;
        created_at: string;
      }>(
        'SELECT id, name, plan, subscription_id, subscription_status, billing_updated_at, created_at FROM tenants WHERE id = $1',
        [id],
      );
      if (!rows[0]) return null;
      return {
        id: rows[0].id,
        name: rows[0].name,
        plan: (rows[0].plan as Tenant['plan']) || 'developer',
        subscriptionId: rows[0].subscription_id || undefined,
        subscriptionStatus: rows[0].subscription_status || undefined,
        billingUpdatedAt: rows[0].billing_updated_at || undefined,
        createdAt: rows[0].created_at,
      };
    } catch (err) {
      if (!(err instanceof Error) || !/column .*plan|does not exist/i.test(err.message)) {
        throw err;
      }
      const rows = await this.query<{ id: string; name: string; created_at: string }>(
        'SELECT id, name, created_at FROM tenants WHERE id = $1',
        [id],
      );
      if (!rows[0]) return null;
      return { id: rows[0].id, name: rows[0].name, createdAt: rows[0].created_at };
    }
  }

  async updateTenantPlan(
    tenantId: string,
    plan: 'developer' | 'repository' | 'organization' | 'enterprise',
    subscriptionId?: string,
    subscriptionStatus?: string,
  ): Promise<Tenant | null> {
    try {
      const rows = await this.query<{
        id: string;
        name: string;
        plan: string;
        subscription_id?: string;
        subscription_status?: string;
        billing_updated_at?: string;
        created_at: string;
      }>(
        `UPDATE tenants
         SET plan = $2,
             subscription_id = COALESCE($3, subscription_id),
             subscription_status = COALESCE($4, subscription_status),
             billing_updated_at = NOW()
         WHERE id = $1
         RETURNING id, name, plan, subscription_id, subscription_status, billing_updated_at, created_at`,
        [tenantId, plan, subscriptionId || null, subscriptionStatus || null],
      );
      if (!rows[0]) return null;
      return {
        id: rows[0].id,
        name: rows[0].name,
        plan: rows[0].plan as Tenant['plan'],
        subscriptionId: rows[0].subscription_id || undefined,
        subscriptionStatus: rows[0].subscription_status || undefined,
        billingUpdatedAt: rows[0].billing_updated_at || undefined,
        createdAt: rows[0].created_at,
      };
    } catch (err) {
      if (err instanceof Error && /column .*plan|does not exist/i.test(err.message)) {
        return null;
      }
      throw err;
    }
  }

  private normalizePgTimestamp(value: unknown): string {
    if (value instanceof Date) return value.toISOString();
    return new Date(String(value)).toISOString();
  }

  private async readPgClockSnapshot(client: import('pg').PoolClient): Promise<{
    nowIso: string;
    nowMs: number;
    periodStartIso: string;
    periodEndIso: string;
  }> {
    const clockRes = await client.query<{
      now_ts?: Date | string;
      period_start?: Date | string;
      period_end?: Date | string;
    }>(
      `SELECT
         NOW() AS now_ts,
         (date_trunc('month', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS period_start,
         ((date_trunc('month', NOW() AT TIME ZONE 'UTC') + INTERVAL '1 month') AT TIME ZONE 'UTC') AS period_end`,
    );
    const row = clockRes.rows[0];
    if (row?.now_ts && row.period_start && row.period_end) {
      const nowIso = this.normalizePgTimestamp(row.now_ts);
      return {
        nowIso,
        nowMs: new Date(nowIso).getTime(),
        periodStartIso: this.normalizePgTimestamp(row.period_start),
        periodEndIso: this.normalizePgTimestamp(row.period_end),
      };
    }
    const fallbackNow = new Date();
    const ps = startOfUtcMonth(fallbackNow);
    return {
      nowIso: fallbackNow.toISOString(),
      nowMs: fallbackNow.getTime(),
      periodStartIso: ps.toISOString(),
      periodEndIso: nextUtcMonthStart(ps).toISOString(),
    };
  }

  private async countMonthlyPullRequestsWithClient(
    client: import('pg').PoolClient,
    tenantId: string,
    periodStartIso: string,
    periodEndIso: string,
    useSavepoint: boolean,
  ): Promise<number> {
    const run = async (sql: string, params: unknown[]) => {
      const res = await client.query<{ count: string }>(sql, params);
      return parseInt(res.rows[0]?.count || '0', 10);
    };

    if (useSavepoint) {
      await client.query('SAVEPOINT sp_monthly_pr_count');
    }
    try {
      const count = await run(
        `SELECT COUNT(*)::text AS count
         FROM pull_requests pr
         LEFT JOIN LATERAL (
           SELECT r.period_start
           FROM pr_quota_reservations r
           WHERE r.tenant_id = pr.tenant_id
             AND r.patch_id = pr.patch_id
             AND r.status = 'committed'
           ORDER BY r.committed_at DESC NULLS LAST, r.created_at DESC
           LIMIT 1
         ) qr ON TRUE
         LEFT JOIN delivery_operations dop
           ON dop.tenant_id = pr.tenant_id
          AND dop.patch_id = pr.patch_id
         WHERE pr.tenant_id = $1
           AND pr.is_simulation = FALSE
           AND COALESCE(qr.period_start, dop.period_start, pr.created_at) >= $2::timestamptz
           AND COALESCE(qr.period_start, dop.period_start, pr.created_at) < $3::timestamptz`,
        [tenantId, periodStartIso, periodEndIso],
      );
      if (useSavepoint) {
        await client.query('RELEASE SAVEPOINT sp_monthly_pr_count');
      }
      return count;
    } catch (err) {
      if (useSavepoint) {
        await client.query('ROLLBACK TO SAVEPOINT sp_monthly_pr_count');
      }
      if (
        err instanceof Error &&
        /pr_quota_reservations|delivery_operations|period_start|is_simulation|does not exist/i.test(
          err.message,
        )
      ) {
        if (useSavepoint) {
          await client.query('SAVEPOINT sp_monthly_pr_count_fb1');
        }
        try {
          const count = await run(
            `SELECT COUNT(*)::text AS count
             FROM pull_requests pr
             LEFT JOIN LATERAL (
               SELECT r.period_start
               FROM pr_quota_reservations r
               WHERE r.tenant_id = pr.tenant_id
                 AND r.patch_id = pr.patch_id
                 AND r.status = 'committed'
               ORDER BY r.committed_at DESC NULLS LAST, r.created_at DESC
               LIMIT 1
             ) qr ON TRUE
             WHERE pr.tenant_id = $1
               AND pr.is_simulation = FALSE
               AND COALESCE(qr.period_start, pr.created_at) >= $2::timestamptz
               AND COALESCE(qr.period_start, pr.created_at) < $3::timestamptz`,
            [tenantId, periodStartIso, periodEndIso],
          );
          if (useSavepoint) {
            await client.query('RELEASE SAVEPOINT sp_monthly_pr_count_fb1');
          }
          return count;
        } catch (fb1Err) {
          if (useSavepoint) {
            await client.query('ROLLBACK TO SAVEPOINT sp_monthly_pr_count_fb1');
          }
          if (
            fb1Err instanceof Error &&
            /pr_quota_reservations|is_simulation|does not exist/i.test(fb1Err.message)
          ) {
            if (useSavepoint) {
              await client.query('SAVEPOINT sp_monthly_pr_count_fb2');
            }
            try {
              const count = await run(
                `SELECT COUNT(*)::text AS count FROM pull_requests
                 WHERE tenant_id = $1 AND is_simulation = FALSE
                   AND created_at >= $2::timestamptz AND created_at < $3::timestamptz`,
                [tenantId, periodStartIso, periodEndIso],
              );
              if (useSavepoint) {
                await client.query('RELEASE SAVEPOINT sp_monthly_pr_count_fb2');
              }
              return count;
            } catch (fb2Err) {
              if (useSavepoint) {
                await client.query('ROLLBACK TO SAVEPOINT sp_monthly_pr_count_fb2');
              }
              if (
                fb2Err instanceof Error &&
                /column .*is_simulation|does not exist/i.test(fb2Err.message)
              ) {
                return run(
                  `SELECT COUNT(*)::text AS count FROM pull_requests
                   WHERE tenant_id = $1
                     AND created_at >= $2::timestamptz AND created_at < $3::timestamptz`,
                  [tenantId, periodStartIso, periodEndIso],
                );
              }
              throw fb2Err;
            }
          }
          throw fb1Err;
        }
      }
      throw err;
    }
  }

  private async countHeldReservationsWithClient(
    client: import('pg').PoolClient,
    tenantId: string,
    periodStartIso: string,
    periodEndIso: string,
    nowIso: string,
    excludePatchId: string | null,
    useSavepoint: boolean,
  ): Promise<{ held: number; tableAvailable: boolean }> {
    if (useSavepoint) {
      await client.query('SAVEPOINT sp_held_res_count');
    }
    try {
      const params: unknown[] = [tenantId, periodStartIso, periodEndIso, nowIso];
      const excludeClause = excludePatchId ? ' AND r.patch_id <> $5' : '';
      if (excludePatchId) params.push(excludePatchId);
      const res = await client.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count
         FROM pr_quota_reservations r
         WHERE r.tenant_id = $1
           AND r.period_start >= $2::timestamptz
           AND r.period_start < $3::timestamptz
           AND r.status = 'reserved'${excludeClause}
           AND (
             r.expires_at > $4::timestamptz
             OR EXISTS (
               SELECT 1 FROM delivery_operations d
               WHERE d.tenant_id = r.tenant_id
                 AND d.patch_id = r.patch_id
                 AND ${SQL_RETAIN_QUOTA_AGAINST_DELIVERY_OPERATION}
             )
           )`,
        params,
      );
      if (useSavepoint) {
        await client.query('RELEASE SAVEPOINT sp_held_res_count');
      }
      return { held: parseInt(res.rows[0]?.count || '0', 10), tableAvailable: true };
    } catch (err) {
      if (useSavepoint) {
        await client.query('ROLLBACK TO SAVEPOINT sp_held_res_count');
      }
      if (
        err instanceof Error &&
        /pr_quota_reservations|does not exist/i.test(err.message) &&
        !/delivery_operations|github_request_phase|reconcile_status/i.test(err.message)
      ) {
        return { held: 0, tableAvailable: false };
      }
      if (
        err instanceof Error &&
        /delivery_operations|github_request_phase|reconcile_status|does not exist/i.test(
          err.message,
        )
      ) {
        if (useSavepoint) {
          await client.query('SAVEPOINT sp_held_res_count_fb');
        }
        try {
          const params: unknown[] = [tenantId, periodStartIso, periodEndIso, nowIso];
          const excludeClause = excludePatchId ? ' AND r.patch_id <> $5' : '';
          if (excludePatchId) params.push(excludePatchId);
          const res = await client.query<{ count: string }>(
            `SELECT COUNT(*)::text AS count
             FROM pr_quota_reservations r
             WHERE r.tenant_id = $1
               AND r.period_start >= $2::timestamptz
               AND r.period_start < $3::timestamptz
               AND r.status = 'reserved'${excludeClause}
               AND r.expires_at > $4::timestamptz`,
            params,
          );
          if (useSavepoint) {
            await client.query('RELEASE SAVEPOINT sp_held_res_count_fb');
          }
          return { held: parseInt(res.rows[0]?.count || '0', 10), tableAvailable: true };
        } catch (fbErr) {
          if (useSavepoint) {
            await client.query('ROLLBACK TO SAVEPOINT sp_held_res_count_fb');
          }
          if (
            fbErr instanceof Error &&
            /pr_quota_reservations|does not exist/i.test(fbErr.message)
          ) {
            return { held: 0, tableAvailable: false };
          }
          throw fbErr;
        }
      }
      throw err;
    }
  }

  async getMonthlyPullRequestCount(tenantId: string, sinceDate: Date): Promise<number> {
    const periodStart = startOfUtcMonth(sinceDate);
    const periodStartIso = periodStart.toISOString();
    const periodEndIso = nextUtcMonthStart(periodStart).toISOString();
    const client = await this.pool.connect();
    try {
      return await this.countMonthlyPullRequestsWithClient(
        client,
        tenantId,
        periodStartIso,
        periodEndIso,
        false,
      );
    } finally {
      client.release();
    }
  }

  async getMonthlyQuotaUsage(tenantId: string, now?: Date): Promise<MonthlyQuotaUsage> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN READ ONLY');
      const tenantRes = await client.query<{ id: string; plan: string | null }>(
        'SELECT id, plan FROM tenants WHERE id = $1',
        [tenantId],
      );
      if (!tenantRes.rows[0]) {
        throw new Error(`Tenant ${tenantId} not found`);
      }
      const plan = (tenantRes.rows[0].plan || 'developer') as TenantPlan;

      const clock = await this.readPgClockSnapshot(client);
      const nowIso = clock.nowIso;
      let periodStartIso: string;
      let periodEndIso: string;
      if (now) {
        const ps = startOfUtcMonth(now);
        periodStartIso = ps.toISOString();
        periodEndIso = nextUtcMonthStart(ps).toISOString();
      } else {
        periodStartIso = clock.periodStartIso;
        periodEndIso = clock.periodEndIso;
      }

      const used = await this.countMonthlyPullRequestsWithClient(
        client,
        tenantId,
        periodStartIso,
        periodEndIso,
        true,
      );
      const { held } = await this.countHeldReservationsWithClient(
        client,
        tenantId,
        periodStartIso,
        periodEndIso,
        nowIso,
        null,
        true,
      );
      await client.query('COMMIT');

      const limit = monthlyPrQuotaForPlan(plan);
      const total = used + held;
      const remaining = Number.isFinite(limit)
        ? Math.max(0, limit - total)
        : Number.POSITIVE_INFINITY;
      return {
        periodStart: periodStartIso,
        periodEnd: periodEndIso,
        used,
        held,
        total,
        limit,
        remaining,
      };
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async getDeliveryQuotaState(tenantId: string, patchId: string): Promise<DeliveryQuotaState> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN READ ONLY');

      // Single PostgreSQL NOW() snapshot for periodStart and all expiry evaluations.
      const {
        nowMs,
        nowIso,
        periodStartIso: currentPeriodStart,
        periodEndIso: currentPeriodEnd,
      } = await this.readPgClockSnapshot(client);

      const tenantRes = await client.query<{ id: string; plan: string | null }>(
        'SELECT id, plan FROM tenants WHERE id = $1',
        [tenantId],
      );
      if (!tenantRes.rows[0]) {
        throw new Error(`Tenant ${tenantId} not found`);
      }
      const plan = (tenantRes.rows[0].plan || 'developer') as TenantPlan;
      const limit = monthlyPrQuotaForPlan(plan);

      let op: DeliveryOperationRecord | null = null;
      await client.query('SAVEPOINT sp_quota_state_op');
      try {
        const opRes = await client.query<Record<string, unknown>>(
          'SELECT * FROM delivery_operations WHERE tenant_id = $1 AND patch_id = $2',
          [tenantId, patchId],
        );
        if (opRes.rows[0]) {
          op = this.mapDeliveryOperationRow(opRes.rows[0]);
        }
        await client.query('RELEASE SAVEPOINT sp_quota_state_op');
      } catch (err) {
        await client.query('ROLLBACK TO SAVEPOINT sp_quota_state_op');
        if (!(err instanceof Error) || !/delivery_operations|does not exist/i.test(err.message)) {
          throw err;
        }
      }

      type RawResRow = {
        id: string;
        tenant_id: string;
        patch_id: string;
        period_start: Date | string;
        status: 'reserved' | 'committed' | 'released';
        worker_id: string;
        expires_at: Date | string;
      };

      let reservationTableAvailable = true;
      let linkedRow: RawResRow | null = null;
      let currentReservedRow: RawResRow | null = null;
      let hasReservationHistory = false;
      let hasCommittedReservation = false;

      await client.query('SAVEPOINT sp_quota_state_res');
      try {
        if (op?.reservationId) {
          // Exact-ID lookup without tenant/patch filter so foreign ownership fails closed.
          const exactRes = await client.query<RawResRow>(
            `SELECT id, tenant_id, patch_id, period_start, status, worker_id, expires_at
             FROM pr_quota_reservations
             WHERE id = $1`,
            [op.reservationId],
          );
          linkedRow = exactRes.rows[0] ?? null;
        } else {
          // Include current-month and prior-month reserved rows (e.g., UTC midnight rollover
          // between claimDelivery and post-claim authorization), while excluding future months.
          const curRes = await client.query<RawResRow>(
            `SELECT id, tenant_id, patch_id, period_start, status, worker_id, expires_at
             FROM pr_quota_reservations
             WHERE tenant_id = $1
               AND patch_id = $2
               AND status = 'reserved'
               AND period_start < $3::timestamptz
             ORDER BY (expires_at > $4::timestamptz) DESC, created_at DESC, id DESC
             LIMIT 1`,
            [tenantId, patchId, currentPeriodEnd, nowIso],
          );
          currentReservedRow = curRes.rows[0] ?? null;
        }

        const histRes = await client.query<{ total_count: number; has_committed: boolean | null }>(
          `SELECT
             COUNT(*)::int AS total_count,
             BOOL_OR(status = 'committed') AS has_committed
           FROM pr_quota_reservations
           WHERE tenant_id = $1 AND patch_id = $2`,
          [tenantId, patchId],
        );
        hasReservationHistory = (histRes.rows[0]?.total_count ?? 0) > 0;
        hasCommittedReservation = Boolean(histRes.rows[0]?.has_committed);
        await client.query('RELEASE SAVEPOINT sp_quota_state_res');
      } catch (err) {
        await client.query('ROLLBACK TO SAVEPOINT sp_quota_state_res');
        if (
          err instanceof Error &&
          /pr_quota_reservations|does not exist/i.test(err.message)
        ) {
          reservationTableAvailable = false;
        } else {
          throw err;
        }
      }

      let deliveryClaim: DeliveryClaimSnapshot | null = null;
      const claimRes = await client.query<{
        id: string;
        tenant_id: string;
        patch_id: string;
        worker_id: string;
        status: 'active' | 'released' | 'completed';
        expires_at: Date | string;
      }>(
        `SELECT id, tenant_id, patch_id, worker_id, status, expires_at
         FROM delivery_claims
         WHERE tenant_id = $1 AND patch_id = $2`,
        [tenantId, patchId],
      );
      if (claimRes.rows[0]) {
        const c = claimRes.rows[0];
        const expiresAtIso = this.normalizePgTimestamp(c.expires_at);
        deliveryClaim = {
          id: c.id,
          tenantId: c.tenant_id,
          patchId: c.patch_id,
          workerId: c.worker_id,
          status: c.status,
          expiresAt: expiresAtIso,
          isExpired: new Date(expiresAtIso).getTime() <= nowMs,
        };
      }

      await client.query('COMMIT');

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
        linkedReservation: linkedRow
          ? {
              id: linkedRow.id,
              tenantId: linkedRow.tenant_id,
              patchId: linkedRow.patch_id,
              periodStart: this.normalizePgTimestamp(linkedRow.period_start),
              status: linkedRow.status,
            }
          : null,
        hasReservationHistory,
        hasCommittedReservation,
        reservationTableAvailable,
      });

      let activeRaw: RawResRow | null = null;
      if (op?.reservationId) {
        if (
          linkedRow &&
          linkedRow.tenant_id === tenantId &&
          linkedRow.patch_id === patchId &&
          linkedRow.status === 'reserved'
        ) {
          activeRaw = linkedRow;
        }
      } else {
        activeRaw = currentReservedRow;
      }

      let activeReservation: ActivePatchQuotaReservation | null = null;
      if (activeRaw) {
        const normalizedPeriod = startOfUtcMonth(
          new Date(this.normalizePgTimestamp(activeRaw.period_start)),
        ).toISOString();
        const expiresAtIso = this.normalizePgTimestamp(activeRaw.expires_at);
        activeReservation = {
          id: activeRaw.id,
          tenantId: activeRaw.tenant_id,
          patchId: activeRaw.patch_id,
          periodStart: normalizedPeriod,
          status: activeRaw.status,
          workerId: activeRaw.worker_id,
          expiresAt: expiresAtIso,
          isExpired: new Date(expiresAtIso).getTime() <= nowMs,
          isPriorMonth: normalizedPeriod < currentPeriodStart,
        };
      }

      const operationSnapshot: DeliveryOperationQuotaSnapshot | undefined = op
        ? {
            status: op.status,
            reservationId: op.reservationId,
            periodStart: op.periodStart
              ? startOfUtcMonth(new Date(op.periodStart)).toISOString()
              : undefined,
            workerId: op.workerId,
            leaseExpiresAt: op.leaseExpiresAt,
            isLeaseExpired:
              !op.leaseExpiresAt || new Date(op.leaseExpiresAt).getTime() <= nowMs,
            githubRequestPhase: op.githubRequestPhase,
            githubPrNumber: op.githubPrNumber,
          }
        : undefined;

      return {
        currentPeriodStart,
        plan,
        limit,
        eligibility,
        activeReservation,
        deliveryClaim,
        hasReservationHistory,
        hasCommittedReservation,
        reservationTableAvailable,
        operation: operationSnapshot,
      };
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async createUser(
    tenantId: string,
    email: string,
    role: 'owner' | 'admin' | 'member' | 'reviewer' = 'member',
    githubLogin?: string,
    githubUserId?: string,
    id?: string,
    passwordHash?: string,
  ): Promise<User> {
    const userId = id || `user_${crypto.randomUUID()}`;
    const now = new Date().toISOString();
    await this.pool.query(
      `INSERT INTO users (id, tenant_id, email, role, github_user_id, github_login, password_hash, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (id) DO UPDATE SET email = $3, role = $4, github_login = $6, password_hash = $7`,
      [userId, tenantId, email, role, githubUserId || null, githubLogin || null, passwordHash || null, now],
    );
    return {
      id: userId,
      tenantId,
      email,
      role,
      githubUserId,
      githubLogin,
      passwordHash,
      createdAt: now,
    };
  }

  async getUser(id: string): Promise<User | null> {
    const rows = await this.query<{
      id: string;
      tenant_id: string;
      email: string;
      role: 'owner' | 'admin' | 'member' | 'reviewer';
      github_user_id?: string;
      github_login?: string;
      password_hash?: string;
      created_at: string;
    }>('SELECT id, tenant_id, email, role, github_user_id, github_login, password_hash, created_at FROM users WHERE id = $1', [id]);
    if (!rows[0]) return null;
    return {
      id: rows[0].id,
      tenantId: rows[0].tenant_id,
      email: rows[0].email,
      role: rows[0].role,
      githubUserId: rows[0].github_user_id,
      githubLogin: rows[0].github_login,
      passwordHash: rows[0].password_hash || undefined,
      createdAt: rows[0].created_at,
    };
  }

  async getUserByEmail(email: string): Promise<User | null> {
    const rows = await this.query<{
      id: string;
      tenant_id: string;
      email: string;
      role: 'owner' | 'admin' | 'member' | 'reviewer';
      github_user_id?: string;
      github_login?: string;
      password_hash?: string;
      created_at: string;
    }>('SELECT id, tenant_id, email, role, github_user_id, github_login, password_hash, created_at FROM users WHERE LOWER(email) = LOWER($1)', [email]);
    if (!rows[0]) return null;
    return {
      id: rows[0].id,
      tenantId: rows[0].tenant_id,
      email: rows[0].email,
      role: rows[0].role,
      githubUserId: rows[0].github_user_id,
      githubLogin: rows[0].github_login,
      passwordHash: rows[0].password_hash || undefined,
      createdAt: rows[0].created_at,
    };
  }

  async getUserByGithubUserId(githubUserId: string): Promise<User | null> {
    if (!githubUserId) return null;
    const rows = await this.query<{
      id: string;
      tenant_id: string;
      email: string;
      role: 'owner' | 'admin' | 'member' | 'reviewer';
      github_user_id?: string;
      github_login?: string;
      password_hash?: string;
      created_at: string;
    }>(
      'SELECT id, tenant_id, email, role, github_user_id, github_login, password_hash, created_at FROM users WHERE github_user_id = $1',
      [githubUserId],
    );
    if (!rows[0]) return null;
    return {
      id: rows[0].id,
      tenantId: rows[0].tenant_id,
      email: rows[0].email,
      role: rows[0].role,
      githubUserId: rows[0].github_user_id,
      githubLogin: rows[0].github_login,
      passwordHash: rows[0].password_hash || undefined,
      createdAt: rows[0].created_at,
    };
  }

  async linkGithubAccount(userId: string, githubLogin: string, githubUserId: string): Promise<User> {
    await this.pool.query(
      'UPDATE users SET github_login = $1, github_user_id = $2 WHERE id = $3',
      [githubLogin, githubUserId, userId],
    );
    const rows = await this.query<{
      id: string;
      tenant_id: string;
      email: string;
      role: 'owner' | 'admin' | 'member' | 'reviewer';
      github_user_id?: string;
      github_login?: string;
      password_hash?: string;
      created_at: string;
    }>('SELECT id, tenant_id, email, role, github_user_id, github_login, password_hash, created_at FROM users WHERE id = $1', [userId]);
    if (!rows[0]) throw new Error(`User ${userId} not found after linkGithubAccount`);
    return {
      id: rows[0].id,
      tenantId: rows[0].tenant_id,
      email: rows[0].email,
      role: rows[0].role,
      githubUserId: rows[0].github_user_id,
      githubLogin: rows[0].github_login,
      passwordHash: rows[0].password_hash || undefined,
      createdAt: rows[0].created_at,
    };
  }

  // --- Sessions & Auth ---

  async createSession(userId: string, expiresInHours = 24): Promise<Session> {
    const user = await this.getUser(userId);
    if (!user) throw new Error(`User ${userId} does not exist`);

    const id = `sess_${crypto.randomUUID()}`;
    const now = new Date();
    const expiresAt = new Date(now.getTime() + expiresInHours * 3600 * 1000).toISOString();
    const secret = this.getSessionSigningSecret();
    const body = Buffer.from(
      JSON.stringify({
        id,
        userId: user.id,
        tenantId: user.tenantId,
        expiresAt,
        createdAt: now.toISOString(),
      }),
    ).toString('base64url');

    const sig = crypto.createHmac('sha256', secret).update(body).digest('base64url');
    const token = `v1.${body}.${sig}`;

    const session: Session = {
      id,
      userId: user.id,
      tenantId: user.tenantId,
      token,
      expiresAt,
      createdAt: now.toISOString(),
    };

    await this.pool.query(
      `INSERT INTO sessions (id, user_id, tenant_id, token, expires_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (id) DO UPDATE SET token = $4, expires_at = $5`,
      [session.id, session.userId, session.tenantId, session.token, session.expiresAt, session.createdAt],
    );

    return session;
  }

  async getSession(token: string): Promise<Session | null> {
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
            if (await this.isSessionRevoked(payload.id)) {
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
          }
          return null;
        } catch {
          return null;
        }
      }
    }

    const rows = await this.query<{
      id: string;
      user_id: string;
      tenant_id: string;
      token: string;
      expires_at: string;
      created_at: string;
    }>('SELECT * FROM sessions WHERE token = $1', [token]);

    if (!rows[0]) return null;
    const s = rows[0];
    if (new Date(s.expires_at).getTime() < Date.now()) {
      await this.pool.query('DELETE FROM sessions WHERE id = $1', [s.id]);
      return null;
    }
    if (await this.isSessionRevoked(s.id)) {
      return null;
    }
    return {
      id: s.id,
      userId: s.user_id,
      tenantId: s.tenant_id,
      token: s.token,
      expiresAt: s.expires_at,
      createdAt: s.created_at,
    };
  }

  async revokeSession(tokenOrSessionId: string): Promise<boolean> {
    let sessionId: string | null = null;
    if (tokenOrSessionId.startsWith('v1.')) {
      const parts = tokenOrSessionId.split('.');
      if (parts.length === 3) {
        try {
          const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
          sessionId = payload.id;
        } catch {
          // ignore
        }
      }
    } else if (tokenOrSessionId.startsWith('sess_')) {
      sessionId = tokenOrSessionId;
    }

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      if (sessionId) {
        await client.query(
          'INSERT INTO revoked_sessions (session_id, revoked_at) VALUES ($1, NOW()) ON CONFLICT (session_id) DO NOTHING',
          [sessionId],
        );
      }
      await client.query('DELETE FROM sessions WHERE token = $1 OR id = $2', [tokenOrSessionId, sessionId || tokenOrSessionId]);
      await client.query('COMMIT');
      return true;
    } catch {
      await client.query('ROLLBACK');
      return false;
    } finally {
      client.release();
    }
  }

  async isSessionRevoked(sessionId: string): Promise<boolean> {
    const rows = await this.query('SELECT 1 FROM revoked_sessions WHERE session_id = $1', [sessionId]);
    return rows.length > 0;
  }

  // --- Installations & Repositories ---

  async saveInstallation(
    tenantId: string,
    githubInstallationId: number,
    accountLogin: string,
    accountType: 'User' | 'Organization' = 'User',
  ): Promise<InstallationRecord> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const existing = await client.query(
        'SELECT id, tenant_id FROM installations WHERE github_installation_id = $1',
        [githubInstallationId],
      );
      if (existing.rows.length > 0 && existing.rows[0].tenant_id !== tenantId) {
        throw new Error(
          `Cross-tenant collision: GitHub installation ${githubInstallationId} is already owned by tenant ${existing.rows[0].tenant_id}`,
        );
      }

      const id = existing.rows.length > 0 ? existing.rows[0].id : `inst_${crypto.randomUUID()}`;
      const now = new Date().toISOString();
      await client.query(
        `INSERT INTO installations (id, tenant_id, github_installation_id, account_login, account_type, status, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, 'active', $6, $6)
         ON CONFLICT (github_installation_id) DO UPDATE SET
           account_login = EXCLUDED.account_login,
           status = 'active',
           updated_at = EXCLUDED.updated_at`,
        [id, tenantId, githubInstallationId, accountLogin, accountType, now],
      );
      await client.query('COMMIT');
      return {
        id,
        tenantId,
        githubInstallationId,
        accountLogin,
        accountType,
        status: 'active',
        createdAt: now,
        updatedAt: now,
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async getInstallation(tenantId: string, id: string): Promise<InstallationRecord | null> {
    const rows = await this.query<{
      id: string;
      tenant_id: string;
      github_installation_id: number;
      account_login: string;
      account_type: 'User' | 'Organization';
      status: 'active' | 'suspended' | 'deleted';
      last_event_at?: string | null;
      created_at: string;
      updated_at: string;
    }>('SELECT * FROM installations WHERE id = $1 AND tenant_id = $2', [id, tenantId]);
    if (!rows[0]) return null;
    return {
      id: rows[0].id,
      tenantId: rows[0].tenant_id,
      githubInstallationId: Number(rows[0].github_installation_id),
      accountLogin: rows[0].account_login,
      accountType: rows[0].account_type,
      status: rows[0].status,
      lastEventAt: rows[0].last_event_at ?? undefined,
      createdAt: rows[0].created_at,
      updatedAt: rows[0].updated_at,
    };
  }

  async getInstallationByGithubId(githubInstallationId: number): Promise<InstallationRecord | null> {
    const rows = await this.query<{
      id: string;
      tenant_id: string;
      github_installation_id: number;
      account_login: string;
      account_type: 'User' | 'Organization';
      status: 'active' | 'suspended' | 'deleted';
      last_event_at?: string | null;
      created_at: string;
      updated_at: string;
    }>('SELECT * FROM installations WHERE github_installation_id = $1', [githubInstallationId]);
    if (!rows[0]) return null;
    return {
      id: rows[0].id,
      tenantId: rows[0].tenant_id,
      githubInstallationId: Number(rows[0].github_installation_id),
      accountLogin: rows[0].account_login,
      accountType: rows[0].account_type,
      status: rows[0].status,
      lastEventAt: rows[0].last_event_at ?? undefined,
      createdAt: rows[0].created_at,
      updatedAt: rows[0].updated_at,
    };
  }

  async listInstallations(tenantId: string): Promise<InstallationRecord[]> {
    const rows = await this.query<{
      id: string;
      tenant_id: string;
      github_installation_id: number;
      account_login: string;
      account_type: 'User' | 'Organization';
      status: 'active' | 'suspended' | 'deleted';
      created_at: string;
      updated_at: string;
    }>("SELECT * FROM installations WHERE tenant_id = $1 AND status = 'active' ORDER BY created_at DESC", [tenantId]);
    return rows.map(r => ({
      id: r.id,
      tenantId: r.tenant_id,
      githubInstallationId: Number(r.github_installation_id),
      accountLogin: r.account_login,
      accountType: r.account_type,
      status: r.status,
      lastEventAt: (r as { last_event_at?: string }).last_event_at ?? undefined,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  async updateInstallationStatus(
    tenantId: string,
    githubInstallationId: number,
    status: 'active' | 'suspended' | 'deleted',
    eventTimeMs?: number,
  ): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const now = new Date().toISOString();
      const hasLastEventAt = await client.query<{ exists: boolean }>(
        `SELECT EXISTS (
           SELECT 1 FROM information_schema.columns
           WHERE table_name = 'installations' AND column_name = 'last_event_at'
         ) AS exists`,
      );
      const supportsLastEventAt = Boolean(hasLastEventAt.rows[0]?.exists);

      if (supportsLastEventAt && typeof eventTimeMs === 'number') {
        const existing = await client.query<{ last_event_at: string | null }>(
          `SELECT last_event_at FROM installations
           WHERE tenant_id = $1 AND github_installation_id = $2`,
          [tenantId, githubInstallationId],
        );
        if (existing.rows[0]?.last_event_at) {
          const last = new Date(existing.rows[0].last_event_at).getTime();
          if (!Number.isNaN(last) && eventTimeMs < last) {
            await client.query('COMMIT');
            return false;
          }
        }
      }

      const res = supportsLastEventAt
        ? await client.query(
            `UPDATE installations
             SET status = $3, updated_at = $4,
                 last_event_at = COALESCE($5::timestamptz, last_event_at)
             WHERE tenant_id = $1 AND github_installation_id = $2
               AND (status != 'deleted' OR $3 = 'deleted')
             RETURNING id`,
            [
              tenantId,
              githubInstallationId,
              status,
              now,
              typeof eventTimeMs === 'number' ? new Date(eventTimeMs).toISOString() : null,
            ],
          )
        : await client.query(
            `UPDATE installations
             SET status = $3, updated_at = $4
             WHERE tenant_id = $1 AND github_installation_id = $2
               AND (status != 'deleted' OR $3 = 'deleted')
             RETURNING id`,
            [tenantId, githubInstallationId, status, now],
          );
      if (res.rows.length === 0) {
        await client.query('COMMIT');
        return false;
      }
      const installationId = res.rows[0].id;
      if (status === 'deleted') {
        await client.query(
          `UPDATE repositories
           SET status = 'revoked', updated_at = $2
           WHERE tenant_id = $1 AND installation_id = $3`,
          [tenantId, now, installationId],
        );
      }
      await client.query('COMMIT');
      return true;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async revokeRepository(tenantId: string, id: string): Promise<boolean> {
    const res = await this.query(
      `UPDATE repositories
       SET status = 'revoked', updated_at = NOW()
       WHERE tenant_id = $1 AND id = $2
       RETURNING id`,
      [tenantId, id],
    );
    return res.length > 0;
  }

  async revokeRepositoryByGithubId(tenantId: string, githubRepoId: number): Promise<boolean> {
    const res = await this.query(
      `UPDATE repositories
       SET status = 'revoked', updated_at = NOW()
       WHERE tenant_id = $1 AND github_repo_id = $2
       RETURNING id`,
      [tenantId, githubRepoId],
    );
    return res.length > 0;
  }

  async saveRepository(
    tenantId: string,
    installationId: string,
    data: Omit<RepositoryRecord, 'id' | 'tenantId' | 'installationId' | 'status' | 'createdAt' | 'updatedAt'> & {
      id?: string;
      status?: 'connected' | 'disconnected' | 'revoked';
    },
  ): Promise<RepositoryRecord> {
    const inst = await this.getInstallation(tenantId, installationId);
    if (!inst) {
      throw new Error(`Installation ${installationId} not found for tenant ${tenantId}`);
    }

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const existing = await client.query(
        'SELECT id, tenant_id FROM repositories WHERE github_repo_id = $1',
        [data.githubRepoId],
      );
      if (existing.rows.length > 0 && existing.rows[0].tenant_id !== tenantId) {
        throw new Error(
          `Cross-tenant collision: GitHub repository ID ${data.githubRepoId} is already owned by tenant ${existing.rows[0].tenant_id}`,
        );
      }

      const id = data.id || (existing.rows.length > 0 ? existing.rows[0].id : `repo_${crypto.randomUUID()}`);
      const now = new Date().toISOString();
      const status = data.status || 'connected';
      const isDemo = Boolean(data.isDemo);

      await client.query(
        `INSERT INTO repositories (id, tenant_id, installation_id, github_repo_id, full_name, owner, name, default_branch, is_private, status, local_path, is_demo, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $13)
         ON CONFLICT (github_repo_id) DO UPDATE SET
           full_name = EXCLUDED.full_name,
           owner = EXCLUDED.owner,
           name = EXCLUDED.name,
           default_branch = EXCLUDED.default_branch,
           is_private = EXCLUDED.is_private,
           status = EXCLUDED.status,
           local_path = EXCLUDED.local_path,
           is_demo = EXCLUDED.is_demo,
           updated_at = EXCLUDED.updated_at`,
        [
          id,
          tenantId,
          installationId,
          data.githubRepoId,
          data.fullName,
          data.owner,
          data.name,
          data.defaultBranch || 'main',
          data.isPrivate,
          status,
          data.localPath || null,
          isDemo,
          now,
        ],
      );
      await client.query('COMMIT');
      return {
        id,
        tenantId,
        installationId,
        githubRepoId: data.githubRepoId,
        fullName: data.fullName,
        owner: data.owner,
        name: data.name,
        defaultBranch: data.defaultBranch || 'main',
        isPrivate: data.isPrivate,
        status,
        localPath: data.localPath,
        isDemo,
        createdAt: now,
        updatedAt: now,
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async getRepository(tenantId: string, idOrFullName: string): Promise<RepositoryRecord | null> {
    const rows = await this.query<{
      id: string;
      tenant_id: string;
      installation_id: string;
      github_repo_id: number;
      full_name: string;
      owner: string;
      name: string;
      default_branch: string;
      is_private: boolean;
      status: 'connected' | 'disconnected' | 'revoked';
      local_path?: string;
      is_demo: boolean;
      created_at: string;
      updated_at: string;
    }>(
      'SELECT * FROM repositories WHERE tenant_id = $1 AND (id = $2 OR LOWER(full_name) = LOWER($2))',
      [tenantId, idOrFullName],
    );
    if (!rows[0]) return null;
    const r = rows[0];
    return {
      id: r.id,
      tenantId: r.tenant_id,
      installationId: r.installation_id,
      githubRepoId: Number(r.github_repo_id),
      fullName: r.full_name,
      owner: r.owner,
      name: r.name,
      defaultBranch: r.default_branch,
      isPrivate: r.is_private,
      status: r.status,
      localPath: r.local_path,
      isDemo: r.is_demo,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  async listRepositories(tenantId: string): Promise<RepositoryRecord[]> {
    const rows = await this.query<{
      id: string;
      tenant_id: string;
      installation_id: string;
      github_repo_id: number;
      full_name: string;
      owner: string;
      name: string;
      default_branch: string;
      is_private: boolean;
      status: 'connected' | 'disconnected' | 'revoked';
      local_path?: string;
      is_demo: boolean;
      created_at: string;
      updated_at: string;
    }>('SELECT * FROM repositories WHERE tenant_id = $1 ORDER BY created_at DESC', [tenantId]);
    return rows.map(r => ({
      id: r.id,
      tenantId: r.tenant_id,
      installationId: r.installation_id,
      githubRepoId: Number(r.github_repo_id),
      fullName: r.full_name,
      owner: r.owner,
      name: r.name,
      defaultBranch: r.default_branch,
      isPrivate: r.is_private,
      status: r.status,
      localPath: r.local_path,
      isDemo: r.is_demo,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  // --- Onboarding Flow ---

  async createOnboardingState(
    tenantId: string,
    userId: string,
    targetAccount?: string,
    ttlMinutes = 15,
  ): Promise<InstallationOnboardingState> {
    const user = await this.getUser(userId);
    if (!user || user.tenantId !== tenantId) {
      throw new Error(`Unauthorized: user ${userId} does not belong to tenant ${tenantId}`);
    }

    const token = crypto.randomBytes(32).toString('hex');
    const id = `onb_${crypto.randomUUID()}`;
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttlMinutes * 60 * 1000).toISOString();

    await this.pool.query(
      `INSERT INTO onboarding_states (id, token, tenant_id, user_id, target_account, status, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, 'pending', $6, $7)`,
      [id, token, tenantId, userId, targetAccount || null, now.toISOString(), expiresAt],
    );

    return {
      id,
      token,
      tenantId,
      userId,
      targetAccount,
      status: 'pending',
      createdAt: now.toISOString(),
      expiresAt,
    };
  }

  async getOnboardingState(token: string): Promise<InstallationOnboardingState | null> {
    const rows = await this.query<{
      id: string;
      token: string;
      tenant_id: string;
      user_id: string;
      target_account?: string;
      status: 'pending' | 'completed' | 'expired';
      created_at: string;
      expires_at: string;
      completed_at?: string;
      installation_id?: number;
    }>('SELECT * FROM onboarding_states WHERE token = $1', [token]);
    if (!rows[0]) return null;
    const s = rows[0];
    if (new Date(s.expires_at).getTime() < Date.now() && s.status === 'pending') {
      await this.pool.query("UPDATE onboarding_states SET status = 'expired' WHERE id = $1", [s.id]);
      s.status = 'expired';
    }
    return {
      id: s.id,
      token: s.token,
      tenantId: s.tenant_id,
      userId: s.user_id,
      targetAccount: s.target_account,
      status: s.status,
      createdAt: s.created_at,
      expiresAt: s.expires_at,
      completedAt: s.completed_at,
      installationId: s.installation_id ? Number(s.installation_id) : undefined,
    };
  }

  async verifyAndLinkInstallation(
    stateToken: string,
    githubInstallationId: number,
    accountLogin: string,
    accountType: 'User' | 'Organization' = 'User',
  ): Promise<InstallationRecord> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const stateRes = await client.query(
        'SELECT * FROM onboarding_states WHERE token = $1 FOR UPDATE',
        [stateToken],
      );
      const state = stateRes.rows[0];
      if (!state) {
        throw new Error('Invalid or unknown onboarding state token');
      }
      if (new Date(state.expires_at).getTime() < Date.now()) {
        await client.query("UPDATE onboarding_states SET status = 'expired' WHERE id = $1", [state.id]);
        throw new Error('Onboarding state token has expired');
      }
      if (state.status !== 'pending') {
        throw new Error(`Onboarding state token has already been consumed (status: ${state.status})`);
      }
      if (state.target_account && state.target_account.toLowerCase() !== accountLogin.toLowerCase()) {
        throw new Error(`GitHub account mismatch: expected "${state.target_account}", got "${accountLogin}"`);
      }

      // Check existing installation
      const instRes = await client.query(
        'SELECT id, tenant_id FROM installations WHERE github_installation_id = $1',
        [githubInstallationId],
      );
      if (instRes.rows.length > 0 && instRes.rows[0].tenant_id !== state.tenant_id) {
        throw new Error(`GitHub installation ${githubInstallationId} is already linked to another workspace`);
      }

      const instId = instRes.rows.length > 0 ? instRes.rows[0].id : `inst_${crypto.randomUUID()}`;
      const now = new Date().toISOString();
      await client.query(
        `INSERT INTO installations (id, tenant_id, github_installation_id, account_login, account_type, status, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, 'active', $6, $6)
         ON CONFLICT (github_installation_id) DO UPDATE SET
           account_login = EXCLUDED.account_login,
           status = 'active',
           updated_at = EXCLUDED.updated_at`,
        [instId, state.tenant_id, githubInstallationId, accountLogin, accountType, now],
      );

      await client.query(
        "UPDATE onboarding_states SET status = 'completed', completed_at = $1, installation_id = $2 WHERE id = $3",
        [now, githubInstallationId, state.id],
      );

      await client.query('COMMIT');
      return {
        id: instId,
        tenantId: state.tenant_id,
        githubInstallationId,
        accountLogin,
        accountType,
        status: 'active',
        createdAt: now,
        updatedAt: now,
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }


  async createOAuthState(ttlSeconds = 600): Promise<{ token: string; expiresAt: string; persisted: boolean }> {
    const token = generateOAuthStateToken();
    const stateHash = hashOAuthStateToken(token);
    const expiresAt = oauthStateExpiresAt(ttlSeconds);
    const id = `oauth_${crypto.randomUUID()}`;
    try {
      await this.query(
        `INSERT INTO oauth_states (id, state_hash, created_at, expires_at, status)
         VALUES ($1, $2, NOW(), $3, 'pending')`,
        [id, stateHash, expiresAt],
      );
      return { token, expiresAt, persisted: true };
    } catch (err) {
      // Table may not exist until github hardening migration is applied; cookie-only CSRF.
      if (!(err instanceof Error) || !/oauth_states|does not exist/i.test(err.message)) {
        throw err;
      }
      return { token, expiresAt, persisted: false };
    }
  }

  async consumeOAuthState(token: string): Promise<boolean> {
    if (!token) return false;
    const stateHash = hashOAuthStateToken(token);
    try {
      const rows = await this.query<{
        id: string;
        status: string;
        expires_at: string;
      }>('SELECT id, status, expires_at FROM oauth_states WHERE state_hash = $1', [stateHash]);
      if (rows.length === 0) {
        // Table exists but token was never issued — reject forged/replayed state.
        return false;
      }
      const record = rows[0];
      if (record.status !== 'pending') return false;
      if (isOAuthStateExpired(record.expires_at)) {
        await this.query(`UPDATE oauth_states SET status = 'expired' WHERE id = $1`, [record.id]);
        return false;
      }
      const updated = await this.query(
        `UPDATE oauth_states
         SET status = 'consumed', consumed_at = NOW()
         WHERE id = $1 AND status = 'pending'
         RETURNING id`,
        [record.id],
      );
      return updated.length > 0;
    } catch (err) {
      // Fail closed: without oauth_states (pre-migration), do not treat consume as success.
      // Cookie-only CSRF still applies at the route layer when durable store is unavailable.
      if (err instanceof Error && /oauth_states|does not exist/i.test(err.message)) {
        return false;
      }
      throw err;
    }
  }

  // --- Findings ---

  async saveFinding(
    tenantId: string,
    repositoryId: string,
    data: Omit<FindingRecord, 'id' | 'tenantId' | 'repositoryId' | 'createdAt'> & { id?: string; status?: 'open' | 'fixing' | 'validated' | 'approved' | 'pr_created' | 'dismissed' },
  ): Promise<FindingRecord> {
    const id = data.id || `finding_${crypto.randomUUID()}`;
    const now = new Date().toISOString();
    const status = data.status || 'open';

    const res = await this.pool.query<{ id: string; created_at: string }>(
      `INSERT INTO findings (id, tenant_id, repository_id, package_name, from_version, to_version, is_breaking, change_record, impact_analysis, status, source_analysis_performed, analysis_mode, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       ON CONFLICT (tenant_id, repository_id, package_name, from_version, to_version) DO UPDATE SET
         is_breaking = EXCLUDED.is_breaking,
         change_record = EXCLUDED.change_record,
         impact_analysis = EXCLUDED.impact_analysis,
         status = EXCLUDED.status,
         source_analysis_performed = EXCLUDED.source_analysis_performed,
         analysis_mode = EXCLUDED.analysis_mode
       RETURNING id, created_at`,
      [
        id,
        tenantId,
        repositoryId,
        data.packageName,
        data.fromVersion,
        data.toVersion,
        data.isBreaking,
        JSON.stringify(data.changeRecord),
        JSON.stringify(data.impactAnalysis),
        status,
        Boolean(data.sourceAnalysisPerformed),
        data.analysisMode || null,
        now,
      ],
    );

    const actualId = res.rows[0]?.id || id;
    const actualCreatedAt = res.rows[0]?.created_at || now;

    return {
      id: actualId,
      tenantId,
      repositoryId,
      packageName: data.packageName,
      fromVersion: data.fromVersion,
      toVersion: data.toVersion,
      isBreaking: data.isBreaking,
      changeRecord: data.changeRecord,
      impactAnalysis: data.impactAnalysis,
      status,
      sourceAnalysisPerformed: data.sourceAnalysisPerformed,
      analysisMode: data.analysisMode,
      createdAt: actualCreatedAt,
    };
  }

  async getFinding(tenantId: string, id: string): Promise<FindingRecord | null> {
    const rows = await this.query<{
      id: string;
      tenant_id: string;
      repository_id: string;
      package_name: string;
      from_version: string;
      to_version: string;
      is_breaking: boolean;
      change_record: unknown;
      impact_analysis: unknown;
      status: 'open' | 'fixing' | 'validated' | 'approved' | 'pr_created' | 'dismissed';
      source_analysis_performed?: boolean;
      analysis_mode?: 'local-ast' | 'remote-manifest-only' | 'remote-ast';
      created_at: string;
    }>('SELECT * FROM findings WHERE tenant_id = $1 AND id = $2', [tenantId, id]);
    if (!rows[0]) return null;
    const f = rows[0];
    return {
      id: f.id,
      tenantId: f.tenant_id,
      repositoryId: f.repository_id,
      packageName: f.package_name,
      fromVersion: f.from_version,
      toVersion: f.to_version,
      isBreaking: f.is_breaking,
      changeRecord: typeof f.change_record === 'string' ? JSON.parse(f.change_record) : f.change_record as FindingRecord['changeRecord'],
      impactAnalysis: typeof f.impact_analysis === 'string' ? JSON.parse(f.impact_analysis) : f.impact_analysis as FindingRecord['impactAnalysis'],
      status: f.status,
      sourceAnalysisPerformed: f.source_analysis_performed,
      analysisMode: f.analysis_mode,
      createdAt: f.created_at,
    };
  }

  async listFindings(tenantId: string, repositoryId?: string): Promise<FindingRecord[]> {
    const query = repositoryId
      ? 'SELECT * FROM findings WHERE tenant_id = $1 AND repository_id = $2 ORDER BY created_at DESC'
      : 'SELECT * FROM findings WHERE tenant_id = $1 ORDER BY created_at DESC';
    const params = repositoryId ? [tenantId, repositoryId] : [tenantId];
    const rows = await this.query<{
      id: string;
      tenant_id: string;
      repository_id: string;
      package_name: string;
      from_version: string;
      to_version: string;
      is_breaking: boolean;
      change_record: unknown;
      impact_analysis: unknown;
      status: 'open' | 'fixing' | 'validated' | 'approved' | 'pr_created' | 'dismissed';
      source_analysis_performed?: boolean;
      analysis_mode?: 'local-ast' | 'remote-manifest-only' | 'remote-ast';
      created_at: string;
    }>(query, params);

    return rows.map(f => ({
      id: f.id,
      tenantId: f.tenant_id,
      repositoryId: f.repository_id,
      packageName: f.package_name,
      fromVersion: f.from_version,
      toVersion: f.to_version,
      isBreaking: f.is_breaking,
      changeRecord: typeof f.change_record === 'string' ? JSON.parse(f.change_record) : f.change_record as FindingRecord['changeRecord'],
      impactAnalysis: typeof f.impact_analysis === 'string' ? JSON.parse(f.impact_analysis) : f.impact_analysis as FindingRecord['impactAnalysis'],
      status: f.status,
      sourceAnalysisPerformed: f.source_analysis_performed,
      analysisMode: f.analysis_mode,
      createdAt: f.created_at,
    }));
  }

  // --- Patches & Validations ---

  async savePatch(
    tenantId: string,
    findingId: string,
    diffContent: string,
    lockfileUpdates?: string,
  ): Promise<PatchRecord> {
    const finding = await this.getFinding(tenantId, findingId);
    if (!finding) throw new Error(`Finding ${findingId} not found for tenant ${tenantId}`);

    const id = `patch_${crypto.randomUUID()}`;
    const diffHash = crypto.createHash('sha256').update(diffContent).digest('hex');
    const now = new Date().toISOString();

    await this.pool.query(
      `INSERT INTO patches (id, tenant_id, finding_id, diff_content, diff_hash, lockfile_updates, status, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'generated', $7)`,
      [id, tenantId, findingId, diffContent, diffHash, lockfileUpdates || null, now],
    );

    return {
      id,
      tenantId,
      findingId,
      diffContent,
      diffHash,
      lockfileUpdates,
      status: 'generated',
      createdAt: now,
    };
  }

  async getPatch(tenantId: string, id: string): Promise<PatchRecord | null> {
    const rows = await this.query<{
      id: string;
      tenant_id: string;
      finding_id: string;
      diff_content: string;
      diff_hash: string;
      lockfile_updates?: string;
      status: 'generated' | 'validated' | 'rejected';
      created_at: string;
    }>('SELECT * FROM patches WHERE tenant_id = $1 AND id = $2', [tenantId, id]);
    if (!rows[0]) return null;
    const p = rows[0];
    return {
      id: p.id,
      tenantId: p.tenant_id,
      findingId: p.finding_id,
      diffContent: p.diff_content,
      diffHash: p.diff_hash,
      lockfileUpdates: p.lockfile_updates,
      status: p.status,
      createdAt: p.created_at,
    };
  }

  async getPatchByFinding(tenantId: string, findingId: string): Promise<PatchRecord | null> {
    const rows = await this.query<{
      id: string;
      tenant_id: string;
      finding_id: string;
      diff_content: string;
      diff_hash: string;
      lockfile_updates?: string;
      status: 'generated' | 'validated' | 'rejected';
      created_at: string;
    }>('SELECT * FROM patches WHERE tenant_id = $1 AND finding_id = $2 ORDER BY created_at DESC LIMIT 1', [tenantId, findingId]);
    if (!rows[0]) return null;
    const p = rows[0];
    return {
      id: p.id,
      tenantId: p.tenant_id,
      findingId: p.finding_id,
      diffContent: p.diff_content,
      diffHash: p.diff_hash,
      lockfileUpdates: p.lockfile_updates,
      status: p.status,
      createdAt: p.created_at,
    };
  }

  async saveValidation(
    tenantId: string,
    patchId: string,
    data: Omit<ValidationRecord, 'id' | 'tenantId' | 'patchId' | 'createdAt'> & { id?: string },
  ): Promise<ValidationRecord> {
    const patch = await this.getPatch(tenantId, patchId);
    if (!patch) throw new Error(`Patch ${patchId} not found for tenant ${tenantId}`);

    const id = data.id || `val_${crypto.randomUUID()}`;
    const now = new Date().toISOString();

    const client = await this.pool.connect();
    try {
      const proofWithProvenance = data.proof
        ? {
            ...data.proof,
            executionProvenance: data.executionProvenance || data.proof.executionProvenance || 'fixture-verified',
          }
        : null;

      await client.query('BEGIN');
      await client.query(
        `INSERT INTO validations (id, tenant_id, patch_id, status, proof, execution_logs, duration_ms, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (id) DO NOTHING`,
        [
          id,
          tenantId,
          patchId,
          data.status,
          proofWithProvenance ? JSON.stringify(proofWithProvenance) : null,
          data.executionLogs,
          data.durationMs,
          now,
        ],
      );

      const patchStatus = data.status === 'passed' ? 'validated' : 'rejected';
      await client.query('UPDATE patches SET status = $1 WHERE id = $2', [patchStatus, patchId]);

      if (data.status !== 'passed') {
        await client.query(
          "UPDATE approvals SET status = 'invalidated', invalidated_at = NOW(), invalidation_reason = 'Validation rerun failed or inconclusive' WHERE tenant_id = $1 AND patch_id = $2 AND status = 'active'",
          [tenantId, patchId],
        );
      }
      await client.query('COMMIT');

      return {
        id,
        tenantId,
        patchId,
        status: data.status,
        executionProvenance: data.executionProvenance || proofWithProvenance?.executionProvenance,
        proof: proofWithProvenance ?? undefined,
        executionLogs: data.executionLogs,
        durationMs: data.durationMs,
        createdAt: now,
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async getValidation(tenantId: string, id: string): Promise<ValidationRecord | null> {
    const rows = await this.query<{
      id: string;
      tenant_id: string;
      patch_id: string;
      status: 'passed' | 'failed' | 'inconclusive';
      proof: unknown;
      execution_logs: string;
      duration_ms: number;
      created_at: string;
    }>('SELECT * FROM validations WHERE tenant_id = $1 AND id = $2', [tenantId, id]);
    if (!rows[0]) return null;
    const v = rows[0];
    const proof = typeof v.proof === 'string' ? JSON.parse(v.proof) : v.proof as ValidationRecord['proof'];
    const executionProvenance: ValidationRecord['executionProvenance'] =
      proof?.executionProvenance ||
      (v.execution_logs?.startsWith('[FIXTURE-VERIFIED]')
        ? 'fixture-verified'
        : v.execution_logs?.startsWith('[EXECUTED]')
        ? 'executed'
        : proof
        ? 'fixture-verified'
        : 'not-executed');

    return {
      id: v.id,
      tenantId: v.tenant_id,
      patchId: v.patch_id,
      status: v.status,
      executionProvenance,
      proof,
      executionLogs: v.execution_logs,
      durationMs: Number(v.duration_ms),
      createdAt: v.created_at,
    };
  }

  async getValidationByPatch(tenantId: string, patchId: string): Promise<ValidationRecord | null> {
    const rows = await this.query<{
      id: string;
      tenant_id: string;
      patch_id: string;
      status: 'passed' | 'failed' | 'inconclusive';
      proof: unknown;
      execution_logs: string;
      duration_ms: number;
      created_at: string;
    }>('SELECT * FROM validations WHERE tenant_id = $1 AND patch_id = $2 ORDER BY created_at DESC LIMIT 1', [tenantId, patchId]);
    if (!rows[0]) return null;
    const v = rows[0];
    const proof = typeof v.proof === 'string' ? JSON.parse(v.proof) : v.proof as ValidationRecord['proof'];
    const executionProvenance: ValidationRecord['executionProvenance'] =
      proof?.executionProvenance ||
      (v.execution_logs?.startsWith('[FIXTURE-VERIFIED]')
        ? 'fixture-verified'
        : v.execution_logs?.startsWith('[EXECUTED]')
        ? 'executed'
        : proof
        ? 'fixture-verified'
        : 'not-executed');

    return {
      id: v.id,
      tenantId: v.tenant_id,
      patchId: v.patch_id,
      status: v.status,
      executionProvenance,
      proof,
      executionLogs: v.execution_logs,
      durationMs: Number(v.duration_ms),
      createdAt: v.created_at,
    };
  }

  // --- Approvals ---

  async approvePatch(
    tenantId: string,
    patchId: string,
    userId: string,
    expectedDiffHash: string,
  ): Promise<ApprovalRecord> {
    const user = await this.getUser(userId);
    if (!user || user.tenantId !== tenantId) {
      throw new Error(`Unauthorized: user ${userId} does not belong to tenant ${tenantId}`);
    }

    const patch = await this.getPatch(tenantId, patchId);
    if (!patch) throw new Error(`Patch ${patchId} not found`);

    if (patch.diffHash !== expectedDiffHash) {
      throw new Error(`Diff hash mismatch: cannot approve modified patch. Expected ${patch.diffHash}, got ${expectedDiffHash}`);
    }

    const validation = await this.getValidationByPatch(tenantId, patchId);
    if (!validation || validation.status !== 'passed') {
      throw new Error('Cannot approve patch without a verified passing validation');
    }

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        "UPDATE approvals SET status = 'invalidated', invalidated_at = NOW(), invalidation_reason = 'Superseded by new approval' WHERE tenant_id = $1 AND patch_id = $2 AND status = 'active'",
        [tenantId, patchId],
      );

      const id = `appr_${crypto.randomUUID()}`;
      const now = new Date().toISOString();
      await client.query(
        `INSERT INTO approvals (id, tenant_id, patch_id, approved_by_user_id, diff_hash_at_approval, status, approved_at)
         VALUES ($1, $2, $3, $4, $5, 'active', $6)`,
        [id, tenantId, patchId, userId, expectedDiffHash, now],
      );
      await client.query('COMMIT');

      return {
        id,
        tenantId,
        patchId,
        approvedByUserId: userId,
        diffHashAtApproval: expectedDiffHash,
        status: 'active',
        approvedAt: now,
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async getActiveApproval(tenantId: string, patchId: string): Promise<ApprovalRecord | null> {
    const patch = await this.getPatch(tenantId, patchId);
    if (!patch) return null;

    const rows = await this.query<{
      id: string;
      tenant_id: string;
      patch_id: string;
      approved_by_user_id: string;
      diff_hash_at_approval: string;
      status: 'active' | 'invalidated' | 'used';
      approved_at: string;
      invalidated_at?: string;
      invalidation_reason?: string;
    }>("SELECT * FROM approvals WHERE tenant_id = $1 AND patch_id = $2 AND status = 'active' ORDER BY approved_at DESC LIMIT 1", [tenantId, patchId]);

    if (!rows[0]) return null;
    const a = rows[0];
    if (a.diff_hash_at_approval !== patch.diffHash) {
      await this.pool.query("UPDATE approvals SET status = 'invalidated', invalidated_at = NOW() WHERE id = $1", [a.id]);
      return null;
    }
    return {
      id: a.id,
      tenantId: a.tenant_id,
      patchId: a.patch_id,
      approvedByUserId: a.approved_by_user_id,
      diffHashAtApproval: a.diff_hash_at_approval,
      status: a.status,
      approvedAt: a.approved_at,
      invalidatedAt: a.invalidated_at,
      invalidationReason: a.invalidation_reason,
    };
  }

  async invalidateApprovalsForPatch(tenantId: string, patchId: string, reason?: string): Promise<void> {
    await this.pool.query(
      "UPDATE approvals SET status = 'invalidated', invalidated_at = NOW(), invalidation_reason = $3 WHERE tenant_id = $1 AND patch_id = $2 AND status = 'active'",
      [tenantId, patchId, reason || null],
    );
  }

  // --- Pull Requests ---

  async savePullRequest(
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
  ): Promise<PullRequestRecord> {
    const repo = await this.getRepository(tenantId, data.repositoryId);
    if (!repo) throw new Error(`Repository ${data.repositoryId} not found for tenant ${tenantId}`);

    const finding = await this.getFinding(tenantId, data.findingId);
    if (!finding) throw new Error(`Finding ${data.findingId} not found for tenant ${tenantId}`);

    const patch = await this.getPatch(tenantId, data.patchId);
    if (!patch) throw new Error(`Patch ${data.patchId} not found for tenant ${tenantId}`);

    // Immutable parent integrity
    if (finding.repositoryId !== repo.id) {
      throw new Error(`Inconsistent parent relationship: finding ${finding.id} does not belong to repository ${repo.id}`);
    }
    if (patch.findingId !== finding.id) {
      throw new Error(`Inconsistent parent relationship: patch ${patch.id} does not belong to finding ${finding.id}`);
    }

    const client = await this.pool.connect();
    const mapPullRequestRow = (p: Record<string, unknown>): PullRequestRecord => ({
      id: String(p.id),
      tenantId: String(p.tenant_id),
      repositoryId: String(p.repository_id),
      findingId: String(p.finding_id),
      patchId: String(p.patch_id),
      approvalId: String(p.approval_id),
      githubPrNumber: Number(p.github_pr_number),
      githubPrUrl: String(p.github_pr_url),
      branchName: String(p.branch_name),
      commitSha: String(p.commit_sha),
      status: p.status as PullRequestRecord['status'],
      isDraft: p.is_draft as boolean | undefined,
      isSimulation: p.is_simulation as boolean | undefined,
      deliveryBlockedReason: (p.delivery_blocked_reason as string | null) ?? undefined,
      createdAt: p.created_at as string,
      updatedAt: p.updated_at as string,
    });

    try {
      await client.query('BEGIN');

      // Canonical lock order: 1. tenants -> 2. findings -> 3. delivery_operations -> 4. approvals
      const tenantLockRes = await client.query<{ id: string }>(
        'SELECT id FROM tenants WHERE id = $1 FOR UPDATE',
        [tenantId],
      );
      if (!tenantLockRes.rows[0]) {
        throw new Error(`Tenant ${tenantId} not found`);
      }

      const findingLockRes = await client.query<{ id: string; repository_id: string }>(
        'SELECT id, repository_id FROM findings WHERE tenant_id = $1 AND id = $2 FOR UPDATE',
        [tenantId, data.findingId],
      );
      if (!findingLockRes.rows[0]) {
        throw new Error(`Finding ${data.findingId} not found for tenant ${tenantId}`);
      }
      if (findingLockRes.rows[0].repository_id !== repo.id) {
        throw new Error(
          `Inconsistent parent relationship: finding ${data.findingId} does not belong to repository ${repo.id}`,
        );
      }

      const patchLockRes = await client.query<{ id: string; finding_id: string; diff_hash: string }>(
        'SELECT id, finding_id, diff_hash FROM patches WHERE tenant_id = $1 AND id = $2',
        [tenantId, data.patchId],
      );
      if (!patchLockRes.rows[0]) {
        throw new Error(`Patch ${data.patchId} not found for tenant ${tenantId}`);
      }
      if (patchLockRes.rows[0].finding_id !== data.findingId) {
        throw new Error(
          `Inconsistent parent relationship: patch ${data.patchId} does not belong to finding ${data.findingId}`,
        );
      }
      const lockedPatchDiffHash = patchLockRes.rows[0].diff_hash;

      let opRow: Record<string, unknown> | null = null;
      await client.query('SAVEPOINT sp_save_pr_op_lock');
      try {
        const opRes = await client.query<Record<string, unknown>>(
          'SELECT * FROM delivery_operations WHERE tenant_id = $1 AND patch_id = $2 FOR UPDATE',
          [tenantId, data.patchId],
        );
        if (opRes.rows[0]) {
          opRow = opRes.rows[0];
        }
        await client.query('RELEASE SAVEPOINT sp_save_pr_op_lock');
      } catch (opErr) {
        await client.query('ROLLBACK TO SAVEPOINT sp_save_pr_op_lock');
        await client.query('RELEASE SAVEPOINT sp_save_pr_op_lock');
        if (!isUndefinedTableError(opErr, 'delivery_operations')) {
          throw opErr;
        }
      }

      const appRes = await client.query(
        'SELECT * FROM approvals WHERE id = $1 AND tenant_id = $2 FOR UPDATE',
        [data.approvalId, tenantId],
      );
      const approval = appRes.rows[0];
      if (!approval) throw new Error(`Approval ${data.approvalId} not found for tenant ${tenantId}`);
      if (approval.patch_id !== patch.id) {
        throw new Error(
          `Inconsistent parent relationship: approval ${approval.id} does not belong to patch ${patch.id}`,
        );
      }
      if (approval.diff_hash_at_approval !== lockedPatchDiffHash) {
        throw new Error(
          `Approval diff hash mismatch: approval was for ${approval.diff_hash_at_approval}, but patch is ${lockedPatchDiffHash}`,
        );
      }

      // Idempotency: return existing PR if already created for this patch without mutating committed_at.
      const existing = await client.query<Record<string, unknown>>(
        'SELECT * FROM pull_requests WHERE tenant_id = $1 AND patch_id = $2',
        [tenantId, data.patchId],
      );
      if (existing.rows.length > 0) {
        await client.query('COMMIT');
        return mapPullRequestRow(existing.rows[0]);
      }

      // Sibling patch on the same finding already has a PR — refuse second persist.
      const findingPr = await client.query<{ id: string; patch_id: string }>(
        'SELECT id, patch_id FROM pull_requests WHERE tenant_id = $1 AND finding_id = $2',
        [tenantId, data.findingId],
      );
      if (findingPr.rows.length > 0 && findingPr.rows[0].patch_id !== data.patchId) {
        throw new PatchPrConflictError({
          findingId: data.findingId,
          requestedPatchId: data.patchId,
          existingPatchId: findingPr.rows[0].patch_id,
          existingPullRequestId: findingPr.rows[0].id,
        });
      }

      if (approval.status !== 'active') {
        throw new Error(`Approval ${approval.id} is not active (current status: ${approval.status})`);
      }

      if (opRow) {
        if (
          String(opRow.tenant_id) !== tenantId ||
          String(opRow.patch_id) !== data.patchId ||
          String(opRow.finding_id) !== data.findingId
        ) {
          throw new DeliveryReservationInvariantError({
            reason: 'operation_ownership_mismatch',
            tenantId,
            patchId: data.patchId,
            actualTenantId: String(opRow.tenant_id),
            actualPatchId: String(opRow.patch_id),
          });
        }
      }

      // Mark approval as used
      await client.query("UPDATE approvals SET status = 'used' WHERE id = $1", [approval.id]);

      const id = `pr_${crypto.randomUUID()}`;
      const now = new Date().toISOString();
      await client.query('SAVEPOINT sp_save_pr_insert');
      try {
        await client.query(
          `INSERT INTO pull_requests (id, tenant_id, repository_id, finding_id, patch_id, approval_id, github_pr_number, github_pr_url, branch_name, commit_sha, status, is_draft, is_simulation, delivery_blocked_reason, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'open', $11, $12, $13, $14, $14)`,
          [
            id,
            tenantId,
            data.repositoryId,
            data.findingId,
            data.patchId,
            data.approvalId,
            data.githubPrNumber,
            data.githubPrUrl,
            data.branchName,
            data.commitSha,
            Boolean(data.isDraft),
            Boolean(data.isSimulation),
            data.deliveryBlockedReason || null,
            now,
          ],
        );
        await client.query('RELEASE SAVEPOINT sp_save_pr_insert');
      } catch (insertErr) {
        await client.query('ROLLBACK TO SAVEPOINT sp_save_pr_insert');
        await client.query('RELEASE SAVEPOINT sp_save_pr_insert');
        const pgCode = (insertErr as { code?: string })?.code;
        if (pgCode === '23505') {
          const samePatchRace = await client.query<Record<string, unknown>>(
            'SELECT * FROM pull_requests WHERE tenant_id = $1 AND patch_id = $2',
            [tenantId, data.patchId],
          );
          if (samePatchRace.rows[0]) {
            await client.query('ROLLBACK');
            return mapPullRequestRow(samePatchRace.rows[0]);
          }
          const race = await client.query<{ id: string; patch_id: string }>(
            'SELECT id, patch_id FROM pull_requests WHERE tenant_id = $1 AND finding_id = $2',
            [tenantId, data.findingId],
          );
          if (race.rows[0] && race.rows[0].patch_id !== data.patchId) {
            throw new PatchPrConflictError({
              findingId: data.findingId,
              requestedPatchId: data.patchId,
              existingPatchId: race.rows[0].patch_id,
              existingPullRequestId: race.rows[0].id,
            });
          }
        }
        throw insertErr;
      }

      await client.query("UPDATE findings SET status = 'pr_created' WHERE id = $1", [finding.id]);

      const hasExplicitReservationRef = Boolean(
        opRow && opRow.reservation_id !== undefined && opRow.reservation_id !== null,
      );
      const opReservationId = hasExplicitReservationRef ? String(opRow!.reservation_id) : null;
      const currentPeriodStart = startOfUtcMonth();
      const currentPeriodStartIso = currentPeriodStart.toISOString();
      const currentPeriodStartMs = currentPeriodStart.getTime();

      await client.query('SAVEPOINT sp_save_pr_quota');
      try {
        if (opReservationId !== null) {
          const exactRes = await client.query<{
            id: string;
            tenant_id: string;
            patch_id: string;
            period_start: string | Date;
            status: string;
          }>(
            `SELECT id, tenant_id, patch_id, period_start, status
             FROM pr_quota_reservations
             WHERE id = $1
             FOR UPDATE`,
            [opReservationId],
          );
          const exact = exactRes.rows[0];
          if (!exact) {
            throw new DeliveryReservationInvariantError({
              reason: 'missing_reservation',
              tenantId,
              patchId: data.patchId,
              reservationId: opReservationId,
            });
          }
          if (String(exact.tenant_id) !== tenantId) {
            throw new DeliveryReservationInvariantError({
              reason: 'tenant_mismatch',
              tenantId,
              patchId: data.patchId,
              reservationId: opReservationId,
              actualTenantId: String(exact.tenant_id),
              actualPatchId: String(exact.patch_id),
            });
          }
          if (String(exact.patch_id) !== data.patchId) {
            throw new DeliveryReservationInvariantError({
              reason: 'patch_mismatch',
              tenantId,
              patchId: data.patchId,
              reservationId: opReservationId,
              actualTenantId: String(exact.tenant_id),
              actualPatchId: String(exact.patch_id),
            });
          }

          // Already-committed exact reservation is an idempotent no-op (preserve committed_at).
          if (exact.status === 'reserved') {
            await client.query(
              `UPDATE pr_quota_reservations
               SET status = 'committed', committed_at = $4
               WHERE id = $1 AND tenant_id = $2 AND patch_id = $3 AND status = 'reserved'`,
              [opReservationId, tenantId, data.patchId, now],
            );
          }

          // Verified cross-month retry: also commit active current-month retry reservation for same tenant+patch.
          const exactPeriodStartMs =
            exact.period_start instanceof Date
              ? exact.period_start.getTime()
              : new Date(String(exact.period_start)).getTime();
          if (exactPeriodStartMs !== currentPeriodStartMs) {
            await client.query(
              `UPDATE pr_quota_reservations
               SET status = 'committed', committed_at = $4
               WHERE tenant_id = $1
                 AND patch_id = $2
                 AND period_start = $3::timestamptz
                 AND status = 'reserved'
                 AND id <> $5`,
              [tenantId, data.patchId, currentPeriodStartIso, now, opReservationId],
            );
          }
        } else {
          // Approved fallback for missing operation or NULL reservation_id (including 006-only schema): current UTC month only.
          await client.query(
            `UPDATE pr_quota_reservations
             SET status = 'committed', committed_at = $4
             WHERE tenant_id = $1
               AND patch_id = $2
               AND period_start = $3::timestamptz
               AND status = 'reserved'`,
            [tenantId, data.patchId, currentPeriodStartIso, now],
          );
        }
        await client.query('RELEASE SAVEPOINT sp_save_pr_quota');
      } catch (quotaErr) {
        await client.query('ROLLBACK TO SAVEPOINT sp_save_pr_quota');
        await client.query('RELEASE SAVEPOINT sp_save_pr_quota');
        if (!(opReservationId === null && isUndefinedTableError(quotaErr, 'pr_quota_reservations'))) {
          throw quotaErr;
        }
      }

      await client.query('COMMIT');

      return {
        id,
        tenantId,
        ...data,
        status: 'open',
        createdAt: now,
        updatedAt: now,
      };
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Ignore rollback failure if BEGIN failed or transaction already ended.
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async getPullRequest(tenantId: string, id: string): Promise<PullRequestRecord | null> {
    const rows = await this.query<{
      id: string;
      tenant_id: string;
      repository_id: string;
      finding_id: string;
      patch_id: string;
      approval_id: string;
      github_pr_number: number;
      github_pr_url: string;
      branch_name: string;
      commit_sha: string;
      status: 'open' | 'merged' | 'closed';
      is_draft?: boolean;
      is_simulation?: boolean;
      delivery_blocked_reason?: string;
      created_at: string;
      updated_at: string;
    }>('SELECT * FROM pull_requests WHERE tenant_id = $1 AND id = $2', [tenantId, id]);
    if (!rows[0]) return null;
    const p = rows[0];
    return {
      id: p.id,
      tenantId: p.tenant_id,
      repositoryId: p.repository_id,
      findingId: p.finding_id,
      patchId: p.patch_id,
      approvalId: p.approval_id,
      githubPrNumber: Number(p.github_pr_number),
      githubPrUrl: p.github_pr_url,
      branchName: p.branch_name,
      commitSha: p.commit_sha,
      status: p.status,
      isDraft: p.is_draft,
      isSimulation: p.is_simulation,
      deliveryBlockedReason: p.delivery_blocked_reason,
      createdAt: p.created_at,
      updatedAt: p.updated_at,
    };
  }

  async getPullRequestByCommitSha(commitSha: string): Promise<PullRequestRecord | null> {
    const rows = await this.query<{
      id: string;
      tenant_id: string;
      repository_id: string;
      finding_id: string;
      patch_id: string;
      approval_id: string;
      github_pr_number: number;
      github_pr_url: string;
      branch_name: string;
      commit_sha: string;
      status: 'open' | 'merged' | 'closed';
      is_draft?: boolean;
      is_simulation?: boolean;
      delivery_blocked_reason?: string;
      created_at: string;
      updated_at: string;
    }>('SELECT * FROM pull_requests WHERE commit_sha = ', [commitSha]);
    if (!rows[0]) return null;
    const p = rows[0];
    return {
      id: p.id,
      tenantId: p.tenant_id,
      repositoryId: p.repository_id,
      findingId: p.finding_id,
      patchId: p.patch_id,
      approvalId: p.approval_id,
      githubPrNumber: p.github_pr_number,
      githubPrUrl: p.github_pr_url,
      branchName: p.branch_name,
      commitSha: p.commit_sha,
      status: p.status,
      isDraft: p.is_draft,
      isSimulation: p.is_simulation,
      deliveryBlockedReason: p.delivery_blocked_reason,
      createdAt: p.created_at,
      updatedAt: p.updated_at,
    };
  }

  async updatePullRequestStatus(tenantId: string, id: string, status: 'open' | 'merged' | 'closed'): Promise<boolean> {
    const res = await this.query('UPDATE pull_requests SET status = , updated_at = NOW() WHERE tenant_id =  AND id = ', [status, tenantId, id]);
    return Boolean((res as unknown as { rowCount?: number })?.rowCount);
  }

  async getPullRequestByFinding(tenantId: string, findingId: string): Promise<PullRequestRecord | null> {
    const rows = await this.query<{
      id: string;
      tenant_id: string;
      repository_id: string;
      finding_id: string;
      patch_id: string;
      approval_id: string;
      github_pr_number: number;
      github_pr_url: string;
      branch_name: string;
      commit_sha: string;
      status: 'open' | 'merged' | 'closed';
      is_draft?: boolean;
      is_simulation?: boolean;
      delivery_blocked_reason?: string;
      created_at: string;
      updated_at: string;
    }>('SELECT * FROM pull_requests WHERE tenant_id = $1 AND finding_id = $2', [tenantId, findingId]);
    if (!rows[0]) return null;
    const p = rows[0];
    return {
      id: p.id,
      tenantId: p.tenant_id,
      repositoryId: p.repository_id,
      findingId: p.finding_id,
      patchId: p.patch_id,
      approvalId: p.approval_id,
      githubPrNumber: Number(p.github_pr_number),
      githubPrUrl: p.github_pr_url,
      branchName: p.branch_name,
      commitSha: p.commit_sha,
      status: p.status,
      isDraft: p.is_draft,
      isSimulation: p.is_simulation,
      deliveryBlockedReason: p.delivery_blocked_reason,
      createdAt: p.created_at,
      updatedAt: p.updated_at,
    };
  }

  async listPullRequests(tenantId: string, repositoryId?: string): Promise<PullRequestRecord[]> {
    const query = repositoryId
      ? 'SELECT * FROM pull_requests WHERE tenant_id = $1 AND repository_id = $2 ORDER BY created_at DESC'
      : 'SELECT * FROM pull_requests WHERE tenant_id = $1 ORDER BY created_at DESC';
    const params = repositoryId ? [tenantId, repositoryId] : [tenantId];
    const rows = await this.query<{
      id: string;
      tenant_id: string;
      repository_id: string;
      finding_id: string;
      patch_id: string;
      approval_id: string;
      github_pr_number: number;
      github_pr_url: string;
      branch_name: string;
      commit_sha: string;
      status: 'open' | 'merged' | 'closed';
      is_draft?: boolean;
      is_simulation?: boolean;
      delivery_blocked_reason?: string;
      created_at: string;
      updated_at: string;
    }>(query, params);

    return rows.map(p => ({
      id: p.id,
      tenantId: p.tenant_id,
      repositoryId: p.repository_id,
      findingId: p.finding_id,
      patchId: p.patch_id,
      approvalId: p.approval_id,
      githubPrNumber: Number(p.github_pr_number),
      githubPrUrl: p.github_pr_url,
      branchName: p.branch_name,
      commitSha: p.commit_sha,
      status: p.status,
      isDraft: p.is_draft,
      isSimulation: p.is_simulation,
      deliveryBlockedReason: p.delivery_blocked_reason,
      createdAt: p.created_at,
      updatedAt: p.updated_at,
    }));
  }

  // --- Distributed Delivery Claims ---

  /**
   * Multi-worker claim: lock order is always tenant row then finding row.
   * Writes finding_id, recovers expired active claims for the finding, and
   * inserts a pr_quota_reservations row for finite plans in the same transaction.
   */
  async claimDelivery(
    tenantId: string,
    patchId: string,
    workerId: string,
    ttlSeconds = 180,
  ): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      // Single PostgreSQL NOW() snapshot for period boundaries and expiry decisions.
      const { nowIso, nowMs, periodStartIso, periodEndIso } =
        await this.readPgClockSnapshot(client);
      const expiresAtIso = new Date(nowMs + ttlSeconds * 1000).toISOString();

      // 1) Tenant lock (quota serialization across findings)
      const tenantRes = await client.query<{ id: string; plan: string | null }>(
        'SELECT id, plan FROM tenants WHERE id = $1 FOR UPDATE',
        [tenantId],
      );
      if (!tenantRes.rows[0]) {
        await client.query('ROLLBACK');
        throw new Error(`Tenant ${tenantId} not found`);
      }
      const plan = (tenantRes.rows[0].plan || 'developer') as TenantPlan;

      const patchRes = await client.query<{ finding_id: string }>(
        'SELECT finding_id FROM patches WHERE tenant_id = $1 AND id = $2',
        [tenantId, patchId],
      );
      const findingId = patchRes.rows[0]?.finding_id;
      if (!findingId) {
        await client.query('ROLLBACK');
        throw new Error(`Patch ${patchId} not found for tenant ${tenantId}`);
      }

      // 2) Finding lock (sibling-patch exclusivity)
      const findingLock = await client.query(
        'SELECT id FROM findings WHERE tenant_id = $1 AND id = $2 FOR UPDATE',
        [tenantId, findingId],
      );
      if (!findingLock.rows[0]) {
        await client.query('ROLLBACK');
        throw new Error(`Finding ${findingId} not found for tenant ${tenantId}`);
      }

      // Same-patch PR already exists — idempotent no-op (no new quota reservation).
      const prRes = await client.query(
        'SELECT id FROM pull_requests WHERE tenant_id = $1 AND patch_id = $2',
        [tenantId, patchId],
      );
      if (prRes.rows.length > 0) {
        await client.query('ROLLBACK');
        return false;
      }

      // Finding already has a PR (possibly sibling) — refuse claim.
      const findingPrRes = await client.query<{ id: string; patch_id: string }>(
        'SELECT id, patch_id FROM pull_requests WHERE tenant_id = $1 AND finding_id = $2',
        [tenantId, findingId],
      );
      if (findingPrRes.rows.length > 0) {
        await client.query('ROLLBACK');
        return false;
      }

      // 3) Delivery operation lock (canonical order: tenant → finding → delivery_operations → claims/reservations)
      let ownOp: DeliveryOperationRecord | null = null;
      await client.query('SAVEPOINT sp_claim_op');
      try {
        const ownOpRes = await client.query<Record<string, unknown>>(
          `SELECT * FROM delivery_operations
           WHERE tenant_id = $1 AND patch_id = $2
           FOR UPDATE`,
          [tenantId, patchId],
        );
        if (ownOpRes.rows[0]) {
          ownOp = this.mapDeliveryOperationRow(ownOpRes.rows[0]);
        }

        // Option 3A: terminal operations cannot acquire a new delivery claim or reservation.
        if (ownOp && isTerminalDeliveryOperationStatus(ownOp.status)) {
          await client.query('ROLLBACK');
          return false;
        }

        // H2: expired claim cannot be reclaimed while an op lease is still live.
        // Terminal operations must never block sibling or retry claims (defense-in-depth for legacy rows).
        const liveLease = await client.query<{ patch_id: string }>(
          `SELECT patch_id FROM delivery_operations
           WHERE tenant_id = $1
             AND (
               patch_id = $2
               OR (finding_id = $3 AND patch_id <> $2)
             )
             AND ${SQL_NON_TERMINAL_DELIVERY_OPERATION_STATUS}
             AND lease_expires_at IS NOT NULL
             AND lease_expires_at > $4::timestamptz
           LIMIT 1`,
          [tenantId, patchId, findingId, nowIso],
        );
        await client.query('RELEASE SAVEPOINT sp_claim_op');
        if (liveLease.rows.length > 0) {
          await client.query('ROLLBACK');
          return false;
        }
      } catch (err) {
        await client.query('ROLLBACK TO SAVEPOINT sp_claim_op');
        if (
          !(err instanceof Error) ||
          !/delivery_operations|lease_expires_at|does not exist/i.test(err.message)
        ) {
          throw err;
        }
      }

      // Recover expired-but-still-active claims for this finding (frees unique slot + quota).
      await client.query('SAVEPOINT sp_claim_expired_recovery');
      try {
        const expired = await client.query<{ patch_id: string }>(
          `UPDATE delivery_claims
           SET status = 'released'
           WHERE tenant_id = $1
             AND finding_id = $2
             AND status = 'active'
             AND expires_at <= $3::timestamptz
           RETURNING patch_id`,
          [tenantId, findingId, nowIso],
        );
        if (expired.rows.length > 0) {
          await client.query('SAVEPOINT sp_claim_expired_res');
          try {
            // Skip patches that still retain quota under full M5 semantics.
            await client.query(
              `UPDATE pr_quota_reservations r
               SET status = 'released'
               WHERE r.tenant_id = $1
                 AND r.status = 'reserved'
                 AND r.patch_id = ANY($2::text[])
                 AND NOT EXISTS (
                   SELECT 1 FROM delivery_operations d
                   WHERE d.tenant_id = r.tenant_id
                     AND d.patch_id = r.patch_id
                     AND ${SQL_RETAIN_QUOTA_AGAINST_DELIVERY_OPERATION}
                 )`,
              [tenantId, expired.rows.map((r) => r.patch_id)],
            );
            await client.query('RELEASE SAVEPOINT sp_claim_expired_res');
          } catch (quotaErr) {
            await client.query('ROLLBACK TO SAVEPOINT sp_claim_expired_res');
            if (
              !(quotaErr instanceof Error) ||
              !/pr_quota_reservations|delivery_operations|github_request_phase|reconcile_status|does not exist/i.test(
                quotaErr.message,
              )
            ) {
              throw quotaErr;
            }
          }
        }
        await client.query('RELEASE SAVEPOINT sp_claim_expired_recovery');
      } catch (err) {
        await client.query('ROLLBACK TO SAVEPOINT sp_claim_expired_recovery');
        // Pre-006 schemas lack finding_id; fall back to patch-join recovery.
        if (!(err instanceof Error) || !/finding_id|does not exist/i.test(err.message)) {
          throw err;
        }
        await client.query(
          `UPDATE delivery_claims dc
           SET status = 'released'
           FROM patches p
           WHERE dc.patch_id = p.id
             AND dc.tenant_id = $1
             AND p.finding_id = $2
             AND dc.status = 'active'
             AND dc.expires_at <= $3::timestamptz`,
          [tenantId, findingId, nowIso],
        );
      }

      // Unexpired active sibling claim — refuse.
      await client.query('SAVEPOINT sp_claim_sibling_check');
      try {
        const siblingClaimRes = await client.query(
          `SELECT dc.patch_id FROM delivery_claims dc
           WHERE dc.tenant_id = $1
             AND dc.finding_id = $2
             AND dc.patch_id <> $3
             AND dc.status = 'active'
             AND dc.expires_at > $4::timestamptz`,
          [tenantId, findingId, patchId, nowIso],
        );
        await client.query('RELEASE SAVEPOINT sp_claim_sibling_check');
        if (siblingClaimRes.rows.length > 0) {
          await client.query('ROLLBACK');
          return false;
        }
      } catch (err) {
        await client.query('ROLLBACK TO SAVEPOINT sp_claim_sibling_check');
        if (!(err instanceof Error) || !/finding_id|does not exist/i.test(err.message)) {
          throw err;
        }
      }

      // Unexpired active claim for this same patch — refuse cleanly before quota check.
      const ownActiveClaim = await client.query(
        `SELECT id FROM delivery_claims
         WHERE tenant_id = $1
           AND patch_id = $2
           AND status = 'active'
           AND expires_at > $3::timestamptz`,
        [tenantId, patchId, nowIso],
      );
      if (ownActiveClaim.rows.length > 0) {
        await client.query('ROLLBACK');
        return false;
      }

      // Inspect reservation ownership & history under tenant/finding/op locks.
      type LinkedResRow = {
        id: string;
        tenant_id: string;
        patch_id: string;
        period_start: Date | string;
        status: 'reserved' | 'committed' | 'released';
        worker_id: string;
        expires_at: Date | string;
      };
      let reservationTableAvailable = true;
      let linkedRow: LinkedResRow | null = null;
      let hasReservationHistory = false;
      let hasCommittedReservation = false;

      await client.query('SAVEPOINT sp_claim_res_inspect');
      try {
        if (ownOp?.reservationId) {
          // Exact-ID lookup without tenant/patch filter so foreign ownership fails closed.
          const exactRes = await client.query<LinkedResRow>(
            `SELECT id, tenant_id, patch_id, period_start, status, worker_id, expires_at
             FROM pr_quota_reservations
             WHERE id = $1
             FOR UPDATE`,
            [ownOp.reservationId],
          );
          linkedRow = exactRes.rows[0] ?? null;
        }
        const histRes = await client.query<{ total_count: number; has_committed: boolean | null }>(
          `SELECT
             COUNT(*)::int AS total_count,
             BOOL_OR(status = 'committed') AS has_committed
           FROM pr_quota_reservations
           WHERE tenant_id = $1 AND patch_id = $2`,
          [tenantId, patchId],
        );
        hasReservationHistory = (histRes.rows[0]?.total_count ?? 0) > 0;
        hasCommittedReservation = Boolean(histRes.rows[0]?.has_committed);
        await client.query('RELEASE SAVEPOINT sp_claim_res_inspect');
      } catch (err) {
        await client.query('ROLLBACK TO SAVEPOINT sp_claim_res_inspect');
        if (
          err instanceof Error &&
          /pr_quota_reservations|does not exist/i.test(err.message)
        ) {
          reservationTableAvailable = false;
        } else {
          throw err;
        }
      }

      const eligibility = classifyDeliveryQuotaEligibility({
        tenantId,
        patchId,
        currentPeriodStart: periodStartIso,
        operation: ownOp
          ? {
              status: ownOp.status,
              reservationId: ownOp.reservationId,
              periodStart: ownOp.periodStart,
            }
          : null,
        linkedReservation: linkedRow
          ? {
              id: linkedRow.id,
              tenantId: linkedRow.tenant_id,
              patchId: linkedRow.patch_id,
              periodStart: this.normalizePgTimestamp(linkedRow.period_start),
              status: linkedRow.status,
            }
          : null,
        hasReservationHistory,
        hasCommittedReservation,
        reservationTableAvailable,
      });

      if (eligibility.decision === 'terminal_operation') {
        await client.query('ROLLBACK');
        return false;
      }
      if (eligibility.decision === 'fail_closed_invariant') {
        await client.query('ROLLBACK');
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

      // Sweep expired non-retaining reservations across ALL periods (M5 retain semantics).
      if (reservationTableAvailable) {
        await client.query('SAVEPOINT sp_claim_sweep');
        try {
          await client.query(
            `UPDATE pr_quota_reservations r
             SET status = 'released'
             WHERE r.tenant_id = $1
               AND r.status = 'reserved'
               AND (r.expires_at < NOW() OR r.expires_at <= $2::timestamptz)
               AND NOT EXISTS (
                 SELECT 1 FROM delivery_operations d
                 WHERE d.tenant_id = r.tenant_id
                   AND d.patch_id = r.patch_id
                   AND ${SQL_RETAIN_QUOTA_AGAINST_DELIVERY_OPERATION}
               )`,
            [tenantId, nowIso],
          );
          await client.query('RELEASE SAVEPOINT sp_claim_sweep');
        } catch (err) {
          await client.query('ROLLBACK TO SAVEPOINT sp_claim_sweep');
          if (
            err instanceof Error &&
            /delivery_operations|github_request_phase|reconcile_status|does not exist/i.test(
              err.message,
            )
          ) {
            await client.query('SAVEPOINT sp_claim_sweep_fb');
            try {
              await client.query(
                `UPDATE pr_quota_reservations r
                 SET status = 'released'
                 WHERE r.tenant_id = $1
                   AND r.status = 'reserved'
                   AND r.expires_at <= $2::timestamptz`,
                [tenantId, nowIso],
              );
              await client.query('RELEASE SAVEPOINT sp_claim_sweep_fb');
            } catch (fbErr) {
              await client.query('ROLLBACK TO SAVEPOINT sp_claim_sweep_fb');
              if (
                !(fbErr instanceof Error) ||
                !/pr_quota_reservations|does not exist/i.test(fbErr.message)
              ) {
                throw fbErr;
              }
            }
          } else if (
            !(err instanceof Error) ||
            !/pr_quota_reservations|does not exist/i.test(err.message)
          ) {
            throw err;
          }
        }
      }

      // Authoritative monthly quota enforcement (finite plans only when fresh Month M quota is required).
      const limit = monthlyPrQuotaForPlan(plan);
      if (
        Number.isFinite(limit) &&
        eligibility.decision === 'require_fresh_current_month'
      ) {
        const used = await this.countMonthlyPullRequestsWithClient(
          client,
          tenantId,
          periodStartIso,
          periodEndIso,
          true,
        );
        const { held } = await this.countHeldReservationsWithClient(
          client,
          tenantId,
          periodStartIso,
          periodEndIso,
          nowIso,
          patchId,
          true,
        );
        if (used + held >= limit) {
          await client.query('ROLLBACK');
          throw new QuotaExceededError(plan, used + held, limit);
        }
      }

      const claimId = `claim_${crypto.randomUUID()}`;
      let claimRes;
      await client.query('SAVEPOINT sp_claim_upsert');
      try {
        claimRes = await client.query(
          `INSERT INTO delivery_claims (id, tenant_id, patch_id, finding_id, worker_id, claimed_at, expires_at, status)
           VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $7::timestamptz, 'active')
           ON CONFLICT (patch_id) DO UPDATE SET
             finding_id = EXCLUDED.finding_id,
             worker_id = EXCLUDED.worker_id,
             claimed_at = EXCLUDED.claimed_at,
             expires_at = EXCLUDED.expires_at,
             status = 'active'
           WHERE delivery_claims.status = 'released' OR delivery_claims.expires_at <= $6::timestamptz
           RETURNING id`,
          [claimId, tenantId, patchId, findingId, workerId, nowIso, expiresAtIso],
        );
        await client.query('RELEASE SAVEPOINT sp_claim_upsert');
      } catch (err) {
        await client.query('ROLLBACK TO SAVEPOINT sp_claim_upsert');
        // Pre-006 schema without finding_id column.
        if (err instanceof Error && /finding_id|does not exist/i.test(err.message)) {
          claimRes = await client.query(
            `INSERT INTO delivery_claims (id, tenant_id, patch_id, worker_id, claimed_at, expires_at, status)
             VALUES ($1, $2, $3, $4, $5::timestamptz, $6::timestamptz, 'active')
             ON CONFLICT (patch_id) DO UPDATE SET
               worker_id = EXCLUDED.worker_id,
               claimed_at = EXCLUDED.claimed_at,
               expires_at = EXCLUDED.expires_at,
               status = 'active'
             WHERE delivery_claims.status = 'released' OR delivery_claims.expires_at <= $5::timestamptz
             RETURNING id`,
            [claimId, tenantId, patchId, workerId, nowIso, expiresAtIso],
          );
        } else if (isDeliveryClaimUniquenessViolation(err)) {
          await client.query('ROLLBACK');
          return false;
        } else {
          throw err;
        }
      }

      if (!claimRes.rows.length) {
        await client.query('ROLLBACK');
        return false;
      }

      if (reservationTableAvailable) {
        if (eligibility.decision === 'reuse_reserved') {
          // Reuse exact owned reservation: update worker ownership + monotonic TTL.
          const reused = await client.query<{ id: string }>(
            `UPDATE pr_quota_reservations
             SET worker_id = $1,
                 expires_at = GREATEST(expires_at, $2::timestamptz)
             WHERE id = $3
               AND tenant_id = $4
               AND patch_id = $5
               AND status = 'reserved'
             RETURNING id`,
            [workerId, expiresAtIso, eligibility.reservationId, tenantId, patchId],
          );
          if (!reused.rows.length) {
            await client.query('ROLLBACK');
            throw new DeliveryReservationInvariantError({
              reason: 'missing_reservation',
              tenantId,
              patchId,
              reservationId: eligibility.reservationId,
            });
          }
        } else if (eligibility.decision === 'reuse_prior_unlimited_period') {
          // Preserve originating prior-month unlimited billing period; no Month M reservation created.
        } else if (eligibility.decision === 'require_fresh_current_month') {
          if (Number.isFinite(limit)) {
            const reservationId = `qres_${crypto.randomUUID()}`;
            const upsertRes = await client.query<{ id: string }>(
              `INSERT INTO pr_quota_reservations
                 (id, tenant_id, patch_id, period_start, status, worker_id, created_at, expires_at)
               VALUES ($1, $2, $3, $4::timestamptz, 'reserved', $5, $6::timestamptz, $7::timestamptz)
               ON CONFLICT (patch_id, period_start) DO UPDATE SET
                 status = 'reserved',
                 worker_id = EXCLUDED.worker_id,
                 created_at = EXCLUDED.created_at,
                 expires_at = EXCLUDED.expires_at,
                 committed_at = NULL
               WHERE pr_quota_reservations.status IN ('released', 'reserved')
               RETURNING id`,
              [
                reservationId,
                tenantId,
                patchId,
                periodStartIso,
                workerId,
                nowIso,
                expiresAtIso,
              ],
            );
            const activeResId = upsertRes.rows[0]?.id;
            if (!activeResId) {
              await client.query('ROLLBACK');
              throw new DeliveryReservationInvariantError({
                reason: 'operation_ownership_mismatch',
                tenantId,
                patchId,
                message: `Failed to secure current-month reservation for patch ${patchId}; existing row may already be committed`,
              });
            }
            if (eligibility.rebindOperation && ownOp) {
              await client.query(
                `UPDATE delivery_operations
                 SET reservation_id = $1,
                     period_start = $2::timestamptz,
                     updated_at = $3::timestamptz
                 WHERE tenant_id = $4 AND patch_id = $5`,
                [activeResId, periodStartIso, nowIso, tenantId, patchId],
              );
            }
          } else if (
            eligibility.rebindOperation &&
            ownOp &&
            eligibility.reason === 'released_reservation'
          ) {
            await client.query(
              `UPDATE delivery_operations
               SET reservation_id = NULL,
                   period_start = $1::timestamptz,
                   updated_at = $2::timestamptz
               WHERE tenant_id = $3 AND patch_id = $4`,
              [periodStartIso, nowIso, tenantId, patchId],
            );
          }
        }
      }

      await client.query('COMMIT');
      return true;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // ignore rollback errors after failed BEGIN
      }
      if (
        err instanceof QuotaExceededError ||
        err instanceof PatchPrConflictError ||
        err instanceof DeliveryReservationInvariantError
      ) {
        throw err;
      }
      // Known claim uniqueness races (active-finding or patch_id unique) → refuse claim.
      // Do not treat connection/permission/SQL failures as "already in progress".
      if (isDeliveryClaimUniquenessViolation(err)) {
        return false;
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async releaseDeliveryClaim(
    tenantId: string,
    patchId: string,
    status: 'released' | 'completed',
    expectedWorkerId?: string,
  ): Promise<void> {
    // Mandatory worker-ownership fence: missing/blank expectedWorkerId fails closed (no-op).
    const normalizedExpectedWorkerId = expectedWorkerId?.trim();
    if (!normalizedExpectedWorkerId) {
      return;
    }

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      // Pre-lock resolve (not authoritative until revalidated under locks).
      const patchPeek = await client.query<{ finding_id: string }>(
        'SELECT finding_id FROM patches WHERE tenant_id = $1 AND id = $2',
        [tenantId, patchId],
      );
      const expectedFindingId = patchPeek.rows[0]?.finding_id ?? null;

      // Lock order: tenant → finding → optional delivery_operations → claim/reservation.
      const tenantRes = await client.query('SELECT id FROM tenants WHERE id = $1 FOR UPDATE', [
        tenantId,
      ]);
      if (!tenantRes.rows[0]) {
        throw new Error(`Tenant ${tenantId} not found`);
      }

      if (expectedFindingId) {
        const findingRes = await client.query(
          'SELECT id FROM findings WHERE tenant_id = $1 AND id = $2 FOR UPDATE',
          [tenantId, expectedFindingId],
        );
        if (!findingRes.rows[0]) {
          throw new Error(`Finding ${expectedFindingId} not found for tenant ${tenantId}`);
        }
      }

      // Re-resolve patch finding under tenant lock (ownership revalidation).
      const patchLocked = await client.query<{ finding_id: string }>(
        'SELECT finding_id FROM patches WHERE tenant_id = $1 AND id = $2',
        [tenantId, patchId],
      );
      const findingId = patchLocked.rows[0]?.finding_id ?? null;
      if (expectedFindingId && findingId && findingId !== expectedFindingId) {
        throw new Error(
          `Patch ${patchId} finding ownership changed during releaseDeliveryClaim`,
        );
      }
      if (findingId && findingId !== expectedFindingId) {
        // Finding became visible after peek — lock it before op/claim mutation.
        await client.query(
          'SELECT id FROM findings WHERE tenant_id = $1 AND id = $2 FOR UPDATE',
          [tenantId, findingId],
        );
      }

      let opRow: Record<string, unknown> | null = null;
      await client.query('SAVEPOINT sp_rel_op');
      try {
        const opRes = await client.query(
          `SELECT * FROM delivery_operations WHERE tenant_id = $1 AND patch_id = $2 FOR UPDATE`,
          [tenantId, patchId],
        );
        if (opRes.rows[0]) {
          opRow = opRes.rows[0] as Record<string, unknown>;
          if (String(opRow.tenant_id) !== tenantId || String(opRow.patch_id) !== patchId) {
            throw new Error('Delivery operation tenant/patch ownership mismatch');
          }
          if (findingId && String(opRow.finding_id) !== findingId) {
            throw new Error(
              `Delivery operation finding mismatch for patch ${patchId}; refusing reservation mutation`,
            );
          }
        }
        await client.query('RELEASE SAVEPOINT sp_rel_op');
      } catch (err) {
        await client.query('ROLLBACK TO SAVEPOINT sp_rel_op');
        if (!(err instanceof Error) || !/delivery_operations|does not exist/i.test(err.message)) {
          throw err;
        }
      }

      // Strict worker-ownership fence across all claim statuses:
      // - Mismatched worker_id is a no-op without mutating claims or reservations.
      // - A completed claim is never downgraded back to released.
      const currentClaimRes = await client.query<{ worker_id: string; status: string }>(
        `SELECT worker_id, status FROM delivery_claims
         WHERE tenant_id = $1 AND patch_id = $2
         FOR UPDATE`,
        [tenantId, patchId],
      );
      const currentClaim = currentClaimRes.rows[0];
      if (currentClaim) {
        if (currentClaim.worker_id !== normalizedExpectedWorkerId) {
          await client.query('COMMIT');
          return;
        }
        if (status === 'released' && currentClaim.status === 'completed') {
          await client.query('COMMIT');
          return;
        }
        await client.query(
          `UPDATE delivery_claims
           SET status = $1
           WHERE tenant_id = $2
             AND patch_id = $3
             AND worker_id = $4
             AND ($1 <> 'released' OR status <> 'completed')`,
          [status, tenantId, patchId, normalizedExpectedWorkerId],
        );
      }

      // Reservation release only on abandoned delivery; M5 retain when op requires it.
      // Scoped strictly to this tenantId+patchId+worker_id and status='reserved' (never committed).
      if (status === 'released') {
        await client.query('SAVEPOINT sp_rel_res');
        try {
          await client.query(
            `UPDATE pr_quota_reservations r
             SET status = 'released'
             WHERE r.tenant_id = $1
               AND r.patch_id = $2
               AND r.status = 'reserved'
               AND r.worker_id = $3
               AND NOT EXISTS (
                 SELECT 1 FROM delivery_operations d
                 WHERE d.tenant_id = r.tenant_id
                   AND d.patch_id = r.patch_id
                   AND ${SQL_RETAIN_QUOTA_AGAINST_DELIVERY_OPERATION}
               )`,
            [tenantId, patchId, normalizedExpectedWorkerId],
          );
          await client.query('RELEASE SAVEPOINT sp_rel_res');
        } catch (err) {
          await client.query('ROLLBACK TO SAVEPOINT sp_rel_res');
          if (
            !(err instanceof Error) ||
            !/pr_quota_reservations|delivery_operations|github_request_phase|reconcile_status|does not exist/i.test(
              err.message,
            )
          ) {
            throw err;
          }
        }
      }

      await client.query('COMMIT');
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async getDeliveryClaim(tenantId: string, patchId: string): Promise<DeliveryClaimRecord | null> {
    if (!tenantId || typeof tenantId !== 'string' || tenantId.trim() === '' || tenantId.includes('\0')) {
      return null;
    }
    const rows = await this.query<{
      id: string;
      tenant_id: string;
      patch_id: string;
      worker_id: string;
      claimed_at: string;
      expires_at: string;
      status: 'active' | 'released' | 'completed';
    }>('SELECT * FROM delivery_claims WHERE tenant_id = $1 AND patch_id = $2', [tenantId, patchId]);
    if (!rows[0]) return null;
    const c = rows[0];
    return {
      id: c.id,
      tenantId: c.tenant_id,
      patchId: c.patch_id,
      workerId: c.worker_id,
      claimedAt: c.claimed_at,
      expiresAt: c.expires_at,
      status: c.status,
    };
  }

  // --- Durable delivery operations (S5.1) ---

  private mapDeliveryOperationRow(row: Record<string, unknown>): DeliveryOperationRecord {
    return {
      id: String(row.id),
      tenantId: String(row.tenant_id),
      findingId: String(row.finding_id),
      patchId: String(row.patch_id),
      repositoryId: String(row.repository_id),
      branchName: String(row.branch_name),
      status: row.status as DeliveryOperationStatus,
      githubPrNumber:
        row.github_pr_number === null || row.github_pr_number === undefined
          ? undefined
          : Number(row.github_pr_number),
      githubPrUrl: (row.github_pr_url as string | null) || undefined,
      commitSha: (row.commit_sha as string | null) || undefined,
      expectedCommitSha: (row.expected_commit_sha as string | null) || undefined,
      lastError: (row.last_error as string | null) || undefined,
      lastErrorCode: (row.last_error_code as string | null) || undefined,
      workerId: (row.worker_id as string | null) || undefined,
      leaseExpiresAt: row.lease_expires_at
        ? new Date(String(row.lease_expires_at)).toISOString()
        : undefined,
      attemptCount: Number(row.attempt_count ?? 0),
      nextRetryAt: row.next_retry_at
        ? new Date(String(row.next_retry_at)).toISOString()
        : undefined,
      maxAttempts: Number(row.max_attempts ?? 8),
      reconcileAttemptCount: Number(row.reconcile_attempt_count ?? 0),
      maxReconcileAttempts: Number(row.max_reconcile_attempts ?? 8),
      idempotencyKey: String(row.idempotency_key),
      githubInstallationId:
        row.github_installation_id === null || row.github_installation_id === undefined
          ? undefined
          : Number(row.github_installation_id),
      reservationId: (row.reservation_id as string | null) || undefined,
      periodStart: row.period_start
        ? new Date(String(row.period_start)).toISOString()
        : undefined,
      reconcileStatus: row.reconcile_status as DeliveryOperationRecord['reconcileStatus'],
      githubRequestPhase: row.github_request_phase as DeliveryOperationRecord['githubRequestPhase'],
      createdAt: new Date(String(row.created_at)).toISOString(),
      updatedAt: new Date(String(row.updated_at)).toISOString(),
    };
  }

  private async extendLinkedQuotaReservationTx(
    client: { query: (text: string, params?: unknown[]) => Promise<unknown> },
    tenantId: string,
    patchId: string,
    extendSeconds: number,
    reservationId?: string | null,
    periodStart?: string | null,
  ): Promise<void> {
    if (extendSeconds <= 0) return;
    try {
      if (reservationId) {
        // Exact ownership scope: require matching tenant_id, patch_id, id, and reserved status;
        // never fall back to other reservations and never shorten an existing later expiry.
        await client.query(
          `UPDATE pr_quota_reservations
           SET expires_at = GREATEST(
                 COALESCE(expires_at, '-infinity'::timestamptz),
                 NOW() + ($4::text || ' seconds')::interval
               )
           WHERE tenant_id = $1
             AND patch_id = $2
             AND id = $3
             AND status = 'reserved'`,
          [tenantId, patchId, reservationId, String(extendSeconds)],
        );
        return;
      }
      await client.query(
        `UPDATE pr_quota_reservations
         SET expires_at = GREATEST(
               COALESCE(expires_at, '-infinity'::timestamptz),
               NOW() + ($4::text || ' seconds')::interval
             )
         WHERE tenant_id = $1
           AND patch_id = $2
           AND status = 'reserved'
           AND ($3::timestamptz IS NULL OR period_start = $3::timestamptz)`,
        [tenantId, patchId, periodStart ?? null, String(extendSeconds)],
      );
    } catch (err) {
      if (!(err instanceof Error) || !/pr_quota_reservations|does not exist/i.test(err.message)) {
        throw err;
      }
    }
  }

  /** H2: keep delivery_claims.expires_at >= operation lease expiry for the same patch. */
  private async extendDeliveryClaimExpiryTx(
    client: { query: (text: string, params?: unknown[]) => Promise<{ rows: unknown[] }> },
    tenantId: string,
    patchId: string,
    leaseExpiresAtIso: string,
  ): Promise<void> {
    try {
      await client.query(
        `UPDATE delivery_claims
         SET expires_at = GREATEST(expires_at, $3::timestamptz)
         WHERE tenant_id = $1 AND patch_id = $2 AND status = 'active'`,
        [tenantId, patchId, leaseExpiresAtIso],
      );
    } catch (err) {
      if (!(err instanceof Error) || !/delivery_claims|does not exist/i.test(err.message)) {
        throw err;
      }
    }
  }

  async getDeliveryOperation(
    tenantId: string,
    patchId: string,
  ): Promise<DeliveryOperationRecord | null> {
    if (!tenantId || typeof tenantId !== 'string' || tenantId.trim() === '' || tenantId.includes('\0')) {
      return null;
    }
    const rows = await this.query<Record<string, unknown>>(
      'SELECT * FROM delivery_operations WHERE tenant_id = $1 AND patch_id = $2',
      [tenantId, patchId],
    );
    if (!rows[0]) return null;
    return this.mapDeliveryOperationRow(rows[0]);
  }

  async ensureDeliveryOperation(
    input: EnsureDeliveryOperationInput,
  ): Promise<DeliveryOperationRecord> {
    const { tenantId, patchId, branchName } = input;
    if (!tenantId?.trim() || tenantId.includes('\0')) {
      throw new Error('Unauthorized: invalid tenant id');
    }
    if (!branchName?.trim()) {
      throw new Error('branchName is required for delivery operation');
    }

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const tenantRes = await client.query('SELECT id FROM tenants WHERE id = $1 FOR UPDATE', [
        tenantId,
      ]);
      if (!tenantRes.rows[0]) {
        throw new Error(`Tenant ${tenantId} not found`);
      }

      const patchRes = await client.query<{ finding_id: string }>(
        'SELECT finding_id FROM patches WHERE tenant_id = $1 AND id = $2',
        [tenantId, patchId],
      );
      const findingId = patchRes.rows[0]?.finding_id;
      if (!findingId) {
        throw new Error(`Patch ${patchId} not found for tenant ${tenantId}`);
      }

      const findingRes = await client.query<{ id: string; repository_id: string }>(
        'SELECT id, repository_id FROM findings WHERE tenant_id = $1 AND id = $2 FOR UPDATE',
        [tenantId, findingId],
      );
      if (!findingRes.rows[0]) {
        throw new Error(`Finding ${findingId} not found for tenant ${tenantId}`);
      }
      const repositoryId = findingRes.rows[0].repository_id;

      const existing = await client.query('SELECT * FROM delivery_operations WHERE tenant_id = $1 AND patch_id = $2', [
        tenantId,
        patchId,
      ]);
      if (existing.rows[0]) {
        await client.query('COMMIT');
        return this.mapDeliveryOperationRow(existing.rows[0]);
      }

      const conflict = await client.query<{ patch_id: string }>(
        `SELECT patch_id FROM delivery_operations
         WHERE tenant_id = $1
           AND finding_id = $2
           AND patch_id <> $3
           AND status NOT IN ('local_persisted', 'failed_terminal', 'unresolved_manual_review')
         LIMIT 1`,
        [tenantId, findingId, patchId],
      );
      if (conflict.rows[0]) {
        throw new DeliveryOperationConflictError(
          findingId,
          patchId,
          conflict.rows[0].patch_id,
        );
      }

      let reservationId = input.reservationId ?? null;
      let periodStart = input.periodStart ?? null;
      if (!reservationId) {
        await client.query('SAVEPOINT sp_ensure_op_res');
        try {
          const res = await client.query<{ id: string; period_start: Date | string }>(
            `SELECT id, period_start FROM pr_quota_reservations
             WHERE tenant_id = $1 AND patch_id = $2 AND status = 'reserved'
             ORDER BY created_at DESC LIMIT 1`,
            [tenantId, patchId],
          );
          if (res.rows[0]) {
            reservationId = res.rows[0].id;
            periodStart = this.normalizePgTimestamp(res.rows[0].period_start);
          }
          await client.query('RELEASE SAVEPOINT sp_ensure_op_res');
        } catch (err) {
          await client.query('ROLLBACK TO SAVEPOINT sp_ensure_op_res');
          if (!(err instanceof Error) || !/pr_quota_reservations|does not exist/i.test(err.message)) {
            throw err;
          }
        }
      }
      if (!periodStart) {
        const clock = await this.readPgClockSnapshot(client);
        periodStart = clock.periodStartIso;
      }

      const id = `dop_${crypto.randomUUID()}`;
      const idempotencyKey = deliveryOperationIdempotencyKey(tenantId, patchId);
      const leaseSeconds = input.leaseSeconds ?? 0;
      const workerId = input.workerId ?? null;
      const leaseExpiresAt =
        workerId && leaseSeconds > 0
          ? new Date(Date.now() + leaseSeconds * 1000).toISOString()
          : null;

      try {
        const inserted = await client.query(
          `INSERT INTO delivery_operations (
             id, tenant_id, finding_id, patch_id, repository_id, branch_name, status,
             worker_id, lease_expires_at, attempt_count, max_attempts,
             reconcile_attempt_count, max_reconcile_attempts, idempotency_key,
             github_installation_id, expected_commit_sha, reservation_id, period_start,
             reconcile_status, github_request_phase, created_at, updated_at
           ) VALUES (
             $1,$2,$3,$4,$5,$6,'claimed',
             $7,$8,0,$9,
             0,$10,$11,
             $12,$13,$14,$15,
             'none','none',NOW(),NOW()
           )
           RETURNING *`,
          [
            id,
            tenantId,
            findingId,
            patchId,
            repositoryId,
            branchName,
            workerId,
            leaseExpiresAt,
            input.maxAttempts ?? 8,
            input.maxReconcileAttempts ?? 8,
            idempotencyKey,
            input.githubInstallationId ?? null,
            input.expectedCommitSha ?? null,
            reservationId,
            periodStart,
          ],
        );
        await client.query('COMMIT');
        return this.mapDeliveryOperationRow(inserted.rows[0]);
      } catch (err) {
        const pgCode = (err as { code?: string })?.code;
        if (pgCode === '23505') {
          await client.query('ROLLBACK');
          const raced = await this.getDeliveryOperation(tenantId, patchId);
          if (raced) return raced;
          const findingRace = await this.query<{ patch_id: string }>(
            `SELECT patch_id FROM delivery_operations
             WHERE tenant_id = $1 AND finding_id = $2
               AND status NOT IN ('local_persisted','failed_terminal','unresolved_manual_review')
             LIMIT 1`,
            [tenantId, findingId],
          );
          if (findingRace[0]) {
            throw new DeliveryOperationConflictError(
              findingId,
              patchId,
              findingRace[0].patch_id,
            );
          }
        }
        throw err;
      }
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async acquireDeliveryOperationLease(
    input: AcquireDeliveryOperationLeaseInput,
  ): Promise<DeliveryOperationRecord> {
    const { tenantId, patchId, workerId } = input;
    const leaseSeconds = input.leaseSeconds ?? 120;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const tenantRes = await client.query('SELECT id FROM tenants WHERE id = $1 FOR UPDATE', [
        tenantId,
      ]);
      if (!tenantRes.rows[0]) {
        throw new Error(`Tenant ${tenantId} not found`);
      }

      // Lock order: tenant → finding → operation (matches ensureDeliveryOperation / claimDelivery).
      const peek = await client.query<{ finding_id: string }>(
        'SELECT finding_id FROM delivery_operations WHERE tenant_id = $1 AND patch_id = $2',
        [tenantId, patchId],
      );
      if (!peek.rows[0]) {
        throw new Error(`Delivery operation not found for patch ${patchId}`);
      }
      await client.query(
        'SELECT id FROM findings WHERE tenant_id = $1 AND id = $2 FOR UPDATE',
        [tenantId, peek.rows[0].finding_id],
      );

      const opRes = await client.query(
        `SELECT * FROM delivery_operations WHERE tenant_id = $1 AND patch_id = $2 FOR UPDATE`,
        [tenantId, patchId],
      );
      if (!opRes.rows[0]) {
        throw new Error(`Delivery operation not found for patch ${patchId}`);
      }
      const row = opRes.rows[0] as Record<string, unknown>;
      const currentStatus = row.status as DeliveryOperationStatus;
      if (isTerminalDeliveryOperationStatus(currentStatus)) {
        throw new DeliveryOperationTransitionError(currentStatus, currentStatus);
      }

      const holder = (row.worker_id as string | null) || undefined;
      const leaseExpiry = row.lease_expires_at
        ? new Date(String(row.lease_expires_at)).getTime()
        : 0;
      if (holder && holder !== workerId && leaseExpiry > Date.now()) {
        throw new DeliveryOperationLeaseError(patchId, holder);
      }

      const updated = await client.query(
        `UPDATE delivery_operations
         SET worker_id = $3,
             lease_expires_at = NOW() + ($4::text || ' seconds')::interval,
             updated_at = NOW()
         WHERE tenant_id = $1
           AND patch_id = $2
           AND ${SQL_NON_TERMINAL_DELIVERY_OPERATION_STATUS}
           AND (
             worker_id IS NULL
             OR worker_id = $3
             OR lease_expires_at IS NULL
             OR lease_expires_at <= NOW()
           )
         RETURNING *`,
        [tenantId, patchId, workerId, String(leaseSeconds)],
      );
      if (!updated.rows[0]) {
        const again = await client.query<Record<string, unknown>>(
          'SELECT status, worker_id FROM delivery_operations WHERE tenant_id = $1 AND patch_id = $2',
          [tenantId, patchId],
        );
        const actualStatus = (again.rows[0]?.status as DeliveryOperationStatus | undefined) ?? currentStatus;
        if (isTerminalDeliveryOperationStatus(actualStatus)) {
          throw new DeliveryOperationTransitionError(actualStatus, actualStatus);
        }
        const actualHolder = (again.rows[0]?.worker_id as string | null) || holder;
        throw new DeliveryOperationLeaseError(patchId, actualHolder);
      }

      const mapped = this.mapDeliveryOperationRow(updated.rows[0]);
      if (mapped.leaseExpiresAt) {
        await this.extendDeliveryClaimExpiryTx(
          client,
          tenantId,
          patchId,
          mapped.leaseExpiresAt,
        );
      }
      if (isDeliveryOperationRecoverable(mapped.status)) {
        const extend = input.reservationExtendSeconds ?? leaseSeconds;
        await this.extendLinkedQuotaReservationTx(
          client,
          tenantId,
          patchId,
          extend,
          mapped.reservationId,
          mapped.periodStart,
        );
      }

      await client.query('COMMIT');
      return mapped;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async transitionDeliveryOperation(
    input: TransitionDeliveryOperationInput,
  ): Promise<DeliveryOperationRecord> {
    const { tenantId, patchId, workerId, fromStatus, toStatus } = input;
    const requireLease = input.requireLease !== false;
    assertValidDeliveryOperationTransition(fromStatus, toStatus);

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const tenantRes = await client.query('SELECT id FROM tenants WHERE id = $1 FOR UPDATE', [
        tenantId,
      ]);
      if (!tenantRes.rows[0]) {
        throw new Error(`Tenant ${tenantId} not found`);
      }

      const peek = await client.query<{ finding_id: string; status: DeliveryOperationStatus }>(
        'SELECT finding_id, status FROM delivery_operations WHERE tenant_id = $1 AND patch_id = $2',
        [tenantId, patchId],
      );
      if (!peek.rows[0]) {
        throw new Error(`Delivery operation not found for patch ${patchId}`);
      }
      if (peek.rows[0].status !== fromStatus) {
        throw new DeliveryOperationTransitionError(peek.rows[0].status, toStatus);
      }
      await client.query(
        'SELECT id FROM findings WHERE tenant_id = $1 AND id = $2 FOR UPDATE',
        [tenantId, peek.rows[0].finding_id],
      );

      const opRes = await client.query(
        `SELECT * FROM delivery_operations WHERE tenant_id = $1 AND patch_id = $2 FOR UPDATE`,
        [tenantId, patchId],
      );
      if (!opRes.rows[0]) {
        throw new Error(`Delivery operation not found for patch ${patchId}`);
      }
      const row = opRes.rows[0] as Record<string, unknown>;
      const currentStatus = row.status as DeliveryOperationStatus;
      if (isTerminalDeliveryOperationStatus(currentStatus) || currentStatus !== fromStatus) {
        throw new DeliveryOperationTransitionError(currentStatus, toStatus);
      }

      if (requireLease) {
        const holder = (row.worker_id as string | null) || undefined;
        const leaseExpiry = row.lease_expires_at
          ? new Date(String(row.lease_expires_at)).getTime()
          : 0;
        if (!holder || holder !== workerId || leaseExpiry <= Date.now()) {
          throw new DeliveryOperationLeaseError(patchId, holder);
        }
      }

      const enteringTerminal = isTerminalDeliveryOperationStatus(toStatus);

      const updated = await client.query(
        `UPDATE delivery_operations SET
           status = $3,
           expected_commit_sha = COALESCE($4, expected_commit_sha),
           commit_sha = COALESCE($5, commit_sha),
           github_pr_number = COALESCE($6, github_pr_number),
           github_pr_url = COALESCE($7, github_pr_url),
           github_request_phase = COALESCE($8, github_request_phase),
           reconcile_status = COALESCE($9, reconcile_status),
           last_error = CASE WHEN $10::boolean THEN $11 ELSE last_error END,
           last_error_code = CASE WHEN $12::boolean THEN $13 ELSE last_error_code END,
           next_retry_at = CASE WHEN $14::boolean THEN $15::timestamptz ELSE next_retry_at END,
           reservation_id = COALESCE($16, reservation_id),
           period_start = COALESCE($17::timestamptz, period_start),
           github_installation_id = COALESCE($18, github_installation_id),
           attempt_count = attempt_count + CASE WHEN $19 THEN 1 ELSE 0 END,
           reconcile_attempt_count = reconcile_attempt_count + CASE WHEN $20 THEN 1 ELSE 0 END,
           worker_id = CASE WHEN $21::boolean THEN NULL ELSE worker_id END,
           lease_expires_at = CASE WHEN $21::boolean THEN NULL ELSE lease_expires_at END,
           updated_at = NOW()
         WHERE tenant_id = $1
           AND patch_id = $2
           AND status = $22
           AND ${SQL_NON_TERMINAL_DELIVERY_OPERATION_STATUS}
           AND (
             NOT $23::boolean
             OR (worker_id = $24 AND lease_expires_at IS NOT NULL AND lease_expires_at > NOW())
           )
         RETURNING *`,
        [
          tenantId,
          patchId,
          toStatus,
          input.expectedCommitSha ?? null,
          input.commitSha ?? null,
          input.githubPrNumber ?? null,
          input.githubPrUrl ?? null,
          input.githubRequestPhase ?? null,
          input.reconcileStatus ?? null,
          input.lastError !== undefined,
          input.lastError ?? null,
          input.lastErrorCode !== undefined,
          input.lastErrorCode ?? null,
          input.nextRetryAt !== undefined,
          input.nextRetryAt ?? null,
          input.reservationId ?? null,
          input.periodStart ?? null,
          input.githubInstallationId ?? null,
          Boolean(input.incrementAttempt),
          Boolean(input.incrementReconcileAttempt),
          enteringTerminal,
          fromStatus,
          requireLease,
          workerId,
        ],
      );
      if (!updated.rows[0]) {
        const again = await client.query<Record<string, unknown>>(
          'SELECT status, worker_id FROM delivery_operations WHERE tenant_id = $1 AND patch_id = $2',
          [tenantId, patchId],
        );
        const actualStatus = (again.rows[0]?.status as DeliveryOperationStatus | undefined) ?? currentStatus;
        if (isTerminalDeliveryOperationStatus(actualStatus) || actualStatus !== fromStatus) {
          throw new DeliveryOperationTransitionError(actualStatus, toStatus);
        }
        const actualHolder = (again.rows[0]?.worker_id as string | null) || undefined;
        throw new DeliveryOperationLeaseError(patchId, actualHolder);
      }

      const mapped = this.mapDeliveryOperationRow(updated.rows[0]);
      if (!enteringTerminal && mapped.leaseExpiresAt) {
        await this.extendDeliveryClaimExpiryTx(
          client,
          tenantId,
          patchId,
          mapped.leaseExpiresAt,
        );
      }
      if (!enteringTerminal && isDeliveryOperationRecoverable(toStatus)) {
        const extend = input.reservationExtendSeconds ?? 120;
        await this.extendLinkedQuotaReservationTx(
          client,
          tenantId,
          patchId,
          extend,
          mapped.reservationId,
          mapped.periodStart,
        );
      }

      await client.query('COMMIT');
      return mapped;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Atomic create-intent CAS (H2). Lock order: tenant → finding → delivery_operations → claim/reservation.
   * Only ok:true authorizes a GitHub PR POST.
   */
  async beginCreatingPrPhase(
    input: BeginCreatingPrPhaseInput,
  ): Promise<BeginCreatingPrPhaseResult> {
    const { tenantId, patchId, workerId } = input;
    const leaseSeconds = input.leaseSeconds ?? 180;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const tenantRes = await client.query('SELECT id FROM tenants WHERE id = $1 FOR UPDATE', [
        tenantId,
      ]);
      if (!tenantRes.rows[0]) {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'not_found' };
      }

      const peek = await client.query<{ finding_id: string }>(
        'SELECT finding_id FROM delivery_operations WHERE tenant_id = $1 AND patch_id = $2',
        [tenantId, patchId],
      );
      if (!peek.rows[0]) {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'not_found' };
      }
      await client.query(
        'SELECT id FROM findings WHERE tenant_id = $1 AND id = $2 FOR UPDATE',
        [tenantId, peek.rows[0].finding_id],
      );

      const opRes = await client.query(
        `SELECT * FROM delivery_operations WHERE tenant_id = $1 AND patch_id = $2 FOR UPDATE`,
        [tenantId, patchId],
      );
      if (!opRes.rows[0]) {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'not_found' };
      }
      const row = opRes.rows[0] as Record<string, unknown>;
      const current = this.mapDeliveryOperationRow(row);

      const holder = (row.worker_id as string | null) || undefined;
      const leaseExpiry = row.lease_expires_at
        ? new Date(String(row.lease_expires_at)).getTime()
        : 0;
      if (!holder || holder !== workerId || leaseExpiry <= Date.now()) {
        await client.query('ROLLBACK');
        return {
          ok: false,
          reason: 'lease_lost',
          operation: current,
          holderWorkerId: holder,
        };
      }
      if (current.githubPrNumber != null) {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'pr_number_present', operation: current };
      }
      if (current.githubRequestPhase === 'creating_pr') {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'already_creating_pr', operation: current };
      }
      if (!(CREATING_PR_ELIGIBLE_STATUSES as readonly string[]).includes(current.status)) {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'ineligible_status', operation: current };
      }

      const updated = await client.query(
        `UPDATE delivery_operations
         SET github_request_phase = 'creating_pr',
             lease_expires_at = NOW() + ($3::text || ' seconds')::interval,
             updated_at = NOW()
         WHERE tenant_id = $1
           AND patch_id = $2
           AND worker_id = $4
           AND lease_expires_at > NOW()
           AND github_request_phase IS DISTINCT FROM 'creating_pr'
           AND github_pr_number IS NULL
           AND status = ANY($5::text[])
         RETURNING *`,
        [
          tenantId,
          patchId,
          String(leaseSeconds),
          workerId,
          [...CREATING_PR_ELIGIBLE_STATUSES],
        ],
      );
      if (!updated.rows[0]) {
        // Re-read under lock for unambiguous reason (race lost CAS).
        const again = await client.query(
          `SELECT * FROM delivery_operations WHERE tenant_id = $1 AND patch_id = $2`,
          [tenantId, patchId],
        );
        const mapped = again.rows[0]
          ? this.mapDeliveryOperationRow(again.rows[0] as Record<string, unknown>)
          : undefined;
        await client.query('ROLLBACK');
        if (!mapped) return { ok: false, reason: 'not_found' };
        if (mapped.githubPrNumber != null) {
          return { ok: false, reason: 'pr_number_present', operation: mapped };
        }
        if (mapped.githubRequestPhase === 'creating_pr') {
          return { ok: false, reason: 'already_creating_pr', operation: mapped };
        }
        return {
          ok: false,
          reason: 'lease_lost',
          operation: mapped,
          holderWorkerId: mapped.workerId,
        };
      }

      const mapped = this.mapDeliveryOperationRow(updated.rows[0] as Record<string, unknown>);
      if (mapped.leaseExpiresAt) {
        await this.extendDeliveryClaimExpiryTx(
          client,
          tenantId,
          patchId,
          mapped.leaseExpiresAt,
        );
      }
      const extend = input.reservationExtendSeconds ?? leaseSeconds;
      await this.extendLinkedQuotaReservationTx(
        client,
        tenantId,
        patchId,
        extend,
        mapped.reservationId,
        mapped.periodStart,
      );

      await client.query('COMMIT');
      return { ok: true, operation: mapped };
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async releaseQuotaForFailedTerminalOperation(
    tenantId: string,
    patchId: string,
  ): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      // Pre-lock resolve (not authoritative). Missing op is fail-closed.
      const peek = await client.query<{ finding_id: string }>(
        `SELECT finding_id FROM delivery_operations WHERE tenant_id = $1 AND patch_id = $2`,
        [tenantId, patchId],
      );
      if (!peek.rows[0]) {
        throw new Error(`Delivery operation not found for patch ${patchId}`);
      }
      const expectedFindingId = peek.rows[0].finding_id;

      // Lock order: tenant → finding → delivery_operations → reservations.
      const tenantRes = await client.query('SELECT id FROM tenants WHERE id = $1 FOR UPDATE', [
        tenantId,
      ]);
      if (!tenantRes.rows[0]) {
        throw new Error(`Tenant ${tenantId} not found`);
      }

      const findingRes = await client.query(
        'SELECT id FROM findings WHERE tenant_id = $1 AND id = $2 FOR UPDATE',
        [tenantId, expectedFindingId],
      );
      if (!findingRes.rows[0]) {
        throw new Error(`Finding ${expectedFindingId} not found for tenant ${tenantId}`);
      }

      const opRes = await client.query(
        `SELECT * FROM delivery_operations WHERE tenant_id = $1 AND patch_id = $2 FOR UPDATE`,
        [tenantId, patchId],
      );
      if (!opRes.rows[0]) {
        throw new Error(`Delivery operation not found for patch ${patchId}`);
      }
      const mapped = this.mapDeliveryOperationRow(opRes.rows[0] as Record<string, unknown>);

      // Ownership revalidation after locks.
      if (mapped.tenantId !== tenantId || mapped.patchId !== patchId) {
        throw new Error('Delivery operation tenant/patch ownership mismatch');
      }
      if (mapped.findingId !== expectedFindingId) {
        throw new Error(
          `Delivery operation finding changed for patch ${patchId}; refusing quota release`,
        );
      }

      if (mapped.status !== 'failed_terminal') {
        throw new Error(
          `Cannot release quota: delivery operation status is ${mapped.status}, expected failed_terminal`,
        );
      }
      // M4/M5: full retain semantics.
      if (shouldRetainQuotaAgainstDeliveryOperation(mapped)) {
        if (mapped.githubPrNumber != null) {
          throw new Error(
            'Cannot release quota: delivery operation records a GitHub PR number; hold until reconcile',
          );
        }
        if (mapped.githubRequestPhase === 'creating_pr') {
          throw new Error(
            'Cannot release quota: GitHub create phase is still creating_pr; remote outcome unproven',
          );
        }
        if (mapped.reconcileStatus === 'inconclusive') {
          throw new Error(
            'Cannot release quota: reconcile status is inconclusive; remote outcome unproven',
          );
        }
        throw new Error(
          'Cannot release quota: delivery operation still requires reservation retention',
        );
      }
      try {
        // Strictly this tenant+patch — never another operation's reservation.
        await client.query(
          `UPDATE pr_quota_reservations
           SET status = 'released'
           WHERE tenant_id = $1 AND patch_id = $2 AND status = 'reserved'`,
          [tenantId, patchId],
        );
      } catch (err) {
        if (!(err instanceof Error) || !/pr_quota_reservations|does not exist/i.test(err.message)) {
          throw err;
        }
      }
      await client.query('COMMIT');
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    } finally {
      client.release();
    }
  }

  // --- Watch Targets ---

  async listWatchTargets(tenantId: string): Promise<WatchTargetRecord[]> {
    const rows = await this.query<{
      id: string;
      tenant_id: string;
      package_name: string;
      ecosystem: 'npm' | 'pypi' | 'remote-api';
      current_version: string;
      latest_version: string;
      last_checked_at: string;
      status: 'up_to_date' | 'upgrade_available' | 'error';
      is_demo: boolean;
      notes?: string;
      last_error?: string;
      source: 'registry' | 'fixture-demo' | 'manual';
      created_at: string;
      updated_at: string;
    }>('SELECT * FROM watch_targets WHERE tenant_id = $1', [tenantId]);

    return rows.map(w => ({
      id: w.id,
      tenantId: w.tenant_id,
      packageName: w.package_name,
      ecosystem: w.ecosystem,
      currentVersion: w.current_version,
      latestVersion: w.latest_version,
      lastCheckedAt: w.last_checked_at,
      status: w.status,
      isDemo: w.is_demo,
      notes: w.notes,
      lastError: w.last_error,
      source: w.source,
      createdAt: w.created_at,
      updatedAt: w.updated_at,
    }));
  }

  async getWatchTarget(tenantId: string, packageName: string): Promise<WatchTargetRecord | null> {
    const rows = await this.query<{
      id: string;
      tenant_id: string;
      package_name: string;
      ecosystem: 'npm' | 'pypi' | 'remote-api';
      current_version: string;
      latest_version: string;
      last_checked_at: string;
      status: 'up_to_date' | 'upgrade_available' | 'error';
      is_demo: boolean;
      notes?: string;
      last_error?: string;
      source: 'registry' | 'fixture-demo' | 'manual';
      created_at: string;
      updated_at: string;
    }>('SELECT * FROM watch_targets WHERE tenant_id = $1 AND package_name = $2', [tenantId, packageName]);
    if (!rows[0]) return null;
    const w = rows[0];
    return {
      id: w.id,
      tenantId: w.tenant_id,
      packageName: w.package_name,
      ecosystem: w.ecosystem,
      currentVersion: w.current_version,
      latestVersion: w.latest_version,
      lastCheckedAt: w.last_checked_at,
      status: w.status,
      isDemo: w.is_demo,
      notes: w.notes,
      lastError: w.last_error,
      source: w.source,
      createdAt: w.created_at,
      updatedAt: w.updated_at,
    };
  }

  async saveWatchTarget(
    tenantId: string,
    target: Omit<WatchTargetRecord, 'id' | 'tenantId' | 'createdAt' | 'updatedAt'>,
  ): Promise<WatchTargetRecord> {
    const id = `wt_${crypto.randomUUID()}`;
    const now = new Date().toISOString();
    await this.pool.query(
      `INSERT INTO watch_targets (id, tenant_id, package_name, ecosystem, current_version, latest_version, last_checked_at, status, is_demo, notes, last_error, source, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $13)
       ON CONFLICT (tenant_id, package_name) DO UPDATE SET
         ecosystem = EXCLUDED.ecosystem,
         current_version = EXCLUDED.current_version,
         latest_version = EXCLUDED.latest_version,
         last_checked_at = EXCLUDED.last_checked_at,
         status = EXCLUDED.status,
         is_demo = EXCLUDED.is_demo,
         notes = EXCLUDED.notes,
         last_error = EXCLUDED.last_error,
         source = EXCLUDED.source,
         updated_at = EXCLUDED.updated_at`,
      [
        id,
        tenantId,
        target.packageName,
        target.ecosystem,
        target.currentVersion,
        target.latestVersion,
        target.lastCheckedAt,
        target.status,
        Boolean(target.isDemo),
        target.notes || null,
        target.lastError || null,
        target.source,
        now,
      ],
    );

    return {
      id,
      tenantId,
      ...target,
      createdAt: now,
      updatedAt: now,
    };
  }

  async updateWatchTarget(
    tenantId: string,
    packageName: string,
    updates: Partial<WatchTargetRecord>,
  ): Promise<WatchTargetRecord | null> {
    const existing = await this.getWatchTarget(tenantId, packageName);
    if (!existing) return null;

    const updated = { ...existing, ...updates, updatedAt: new Date().toISOString() };
    await this.pool.query(
      `UPDATE watch_targets SET
         current_version = $3,
         latest_version = $4,
         last_checked_at = $5,
         status = $6,
         notes = $7,
         last_error = $8,
         updated_at = $9
       WHERE tenant_id = $1 AND package_name = $2`,
      [
        tenantId,
        packageName,
        updated.currentVersion,
        updated.latestVersion,
        updated.lastCheckedAt,
        updated.status,
        updated.notes || null,
        updated.lastError || null,
        updated.updatedAt,
      ],
    );
    return updated;
  }

  // --- Webhook Deduplication ---

  async recordWebhookDelivery(deliveryId: string, event: string, signature: string): Promise<boolean> {
    const id = `wh_${crypto.randomUUID()}`;
    const now = new Date().toISOString();
    const res = await this.pool.query(
      `INSERT INTO webhook_deliveries (id, delivery_id, event, signature, processed_at, status)
       VALUES ($1, $2, $3, $4, $5, 'processed')
       ON CONFLICT (delivery_id) DO NOTHING
       RETURNING id`,
      [id, deliveryId, event, signature, now],
    );
    return res.rows.length > 0;
  }

  async getWebhookDelivery(
    deliveryId: string,
  ): Promise<{ deliveryId: string; event: string; signature: string; status: string } | null> {
    const rows = await this.query<{
      delivery_id: string;
      event: string;
      signature: string;
      status: string;
    }>('SELECT delivery_id, event, signature, status FROM webhook_deliveries WHERE delivery_id = $1', [
      deliveryId,
    ]);
    if (!rows[0]) return null;
    return {
      deliveryId: rows[0].delivery_id,
      event: rows[0].event,
      signature: rows[0].signature,
      status: rows[0].status,
    };
  }

  async isWebhookProcessed(deliveryId: string): Promise<boolean> {
    const rows = await this.query('SELECT 1 FROM webhook_deliveries WHERE delivery_id = $1', [deliveryId]);
    return rows.length > 0;
  }

  // --- Durable Job Queue ---

  private mapJobRow<TPayload = unknown, TResult = unknown>(
    row: Record<string, unknown>,
  ): JobRecord<TPayload, TResult> {
    const toIso = (value: unknown): string =>
      value instanceof Date ? value.toISOString() : new Date(String(value)).toISOString();
    const parsePayload = (value: unknown): unknown => {
      if (typeof value === 'string' && (value.startsWith('{') || value.startsWith('['))) {
        try {
          return JSON.parse(value);
        } catch {
          return value;
        }
      }
      return value;
    };

    return {
      id: String(row.id),
      tenantId: String(row.tenant_id),
      repositoryId: String(row.repository_id),
      type: row.type as JobType,
      status: row.status as JobStatus,
      payload: parsePayload(row.payload) as TPayload,
      result:
        row.result !== null && row.result !== undefined
          ? (row.result as TResult)
          : undefined,
      error:
        row.error !== null && row.error !== undefined ? String(row.error) : undefined,
      attempts: Number(row.attempts),
      maxAttempts: Number(row.max_attempts),
      runAfter: toIso(row.run_after),
      lockedAt:
        row.locked_at !== null && row.locked_at !== undefined
          ? toIso(row.locked_at)
          : undefined,
      lockedBy:
        row.locked_by !== null && row.locked_by !== undefined
          ? String(row.locked_by)
          : undefined,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  }

  async createJob<TPayload = unknown>(
    tenantId: string,
    repositoryId: string,
    type: JobType,
    payload: TPayload,
    maxAttempts = 3,
  ): Promise<JobRecord<TPayload>> {
    const requiredTenant = parseRequiredTenantId(tenantId);
    if (!requiredTenant) {
      throw new Error(`Repository ${repositoryId} not found for tenant ${tenantId}`);
    }
    const repo = await this.getRepository(requiredTenant, repositoryId);
    if (!repo) {
      throw new Error(`Repository ${repositoryId} not found for tenant ${tenantId}`);
    }
    const id = `job_${crypto.randomUUID()}`;
    const safeMaxAttempts = Number.isInteger(maxAttempts) && maxAttempts > 0 ? maxAttempts : 3;
    const res = await this.pool.query<Record<string, unknown>>(
      `INSERT INTO jobs (
         id, tenant_id, repository_id, type, status, payload, attempts, max_attempts, run_after, created_at, updated_at
       )
       VALUES ($1, $2, $3, $4, 'queued', $5::jsonb, 0, $6, NOW(), NOW(), NOW())
       RETURNING *`,
      [id, requiredTenant, repositoryId, type, JSON.stringify(payload), safeMaxAttempts],
    );
    return this.mapJobRow<TPayload>(res.rows[0]);
  }

  async getJob(tenantId: string, jobId: string): Promise<JobRecord | null> {
    const requiredTenant = parseRequiredTenantId(tenantId);
    if (!requiredTenant) return null;
    const res = await this.pool.query<Record<string, unknown>>(
      'SELECT * FROM jobs WHERE id = $1 AND tenant_id = $2',
      [jobId, requiredTenant],
    );
    return res.rows[0] ? this.mapJobRow(res.rows[0]) : null;
  }

  async listJobs(tenantId: string, repositoryId?: string): Promise<JobRecord[]> {
    const requiredTenant = parseRequiredTenantId(tenantId);
    if (!requiredTenant) return [];
    const res = repositoryId
      ? await this.pool.query<Record<string, unknown>>(
          'SELECT * FROM jobs WHERE tenant_id = $1 AND repository_id = $2 ORDER BY created_at DESC, id DESC',
          [requiredTenant, repositoryId],
        )
      : await this.pool.query<Record<string, unknown>>(
          'SELECT * FROM jobs WHERE tenant_id = $1 ORDER BY created_at DESC, id DESC',
          [requiredTenant],
        );
    return res.rows.map((row) => this.mapJobRow(row));
  }

  async claimNextJob(tenantId: string, workerId: string): Promise<JobRecord | null> {
    const requiredTenant = parseRequiredTenantId(tenantId);
    if (!requiredTenant) return null;
    const validWorkerId = assertValidJobWorkerId(workerId);

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Phase 1: recover expired running leases for this tenant using SKIP LOCKED
      // so concurrent workers/completers never block or deadlock on active locks.
      await client.query(
        `WITH expired AS (
           SELECT id FROM jobs
           WHERE tenant_id = $1
             AND status = 'running'
             AND locked_at IS NOT NULL
             AND locked_at < NOW() - INTERVAL '10 minutes'
             AND attempts < max_attempts
           ORDER BY id ASC
           FOR UPDATE SKIP LOCKED
         )
         UPDATE jobs j
         SET status = 'queued',
             locked_at = NULL,
             locked_by = NULL,
             updated_at = NOW()
         FROM expired
         WHERE j.id = expired.id
           AND j.tenant_id = $1`,
        [requiredTenant],
      );
      await client.query(
        `WITH expired AS (
           SELECT id FROM jobs
           WHERE tenant_id = $1
             AND status = 'running'
             AND locked_at IS NOT NULL
             AND locked_at < NOW() - INTERVAL '10 minutes'
             AND attempts >= max_attempts
           ORDER BY id ASC
           FOR UPDATE SKIP LOCKED
         )
         UPDATE jobs j
         SET status = 'failed',
             error = 'Job abandoned by worker and exceeded max attempts',
             locked_at = NULL,
             locked_by = NULL,
             updated_at = NOW()
         FROM expired
         WHERE j.id = expired.id
           AND j.tenant_id = $1`,
        [requiredTenant],
      );

      // Phase 2: deterministically claim the next eligible queued job in FIFO order
      // (run_after ASC, created_at ASC, id ASC) within the same transaction.
      const res = await client.query<{ id: string }>(
        `SELECT id FROM jobs
         WHERE tenant_id = $1
           AND status = 'queued'
           AND run_after <= NOW()
         ORDER BY run_after ASC, created_at ASC, id ASC
         LIMIT 1
         FOR UPDATE SKIP LOCKED`,
        [requiredTenant],
      );
      if (res.rows.length === 0) {
        await client.query('COMMIT');
        return null;
      }
      const updated = await client.query<Record<string, unknown>>(
        `UPDATE jobs
         SET status = 'running',
             locked_at = NOW(),
             locked_by = $1,
             attempts = attempts + 1,
             updated_at = NOW()
         WHERE id = $2
           AND tenant_id = $3
           AND status = 'queued'
         RETURNING *`,
        [validWorkerId, res.rows[0].id, requiredTenant],
      );
      await client.query('COMMIT');
      return updated.rows[0] ? this.mapJobRow(updated.rows[0]) : null;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async renewJobLease(tenantId: string, jobId: string, workerId: string): Promise<JobRecord> {
    const requiredTenant = parseRequiredTenantId(tenantId);
    if (!requiredTenant) {
      throw new Error(`Job ${jobId} not found`);
    }
    const validWorkerId = assertValidJobWorkerId(workerId, jobId);

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const res = await client.query<{
        status: JobStatus;
        locked_by: string | null;
        locked_at: Date | null;
        lease_expired: boolean;
      }>(
        `SELECT status,
                locked_by,
                locked_at,
                (locked_at IS NOT NULL AND locked_at < NOW() - INTERVAL '10 minutes') AS lease_expired
         FROM jobs
         WHERE id = $1 AND tenant_id = $2
         FOR UPDATE`,
        [jobId, requiredTenant],
      );
      if (res.rows.length === 0) {
        throw new Error(`Job ${jobId} not found`);
      }
      const row = res.rows[0];
      if (row.status !== 'running') {
        throw new JobTransitionError(jobId, row.status, 'running');
      }
      if (!row.locked_by || !row.locked_at) {
        throw new JobLeaseError({ jobId, reason: 'not_locked', expectedWorkerId: validWorkerId });
      }
      if (row.locked_by !== validWorkerId) {
        throw new JobLeaseError({
          jobId,
          reason: 'worker_mismatch',
          expectedWorkerId: validWorkerId,
          actualWorkerId: row.locked_by,
        });
      }
      if (row.lease_expired) {
        throw new JobLeaseError({
          jobId,
          reason: 'lease_expired',
          expectedWorkerId: validWorkerId,
          actualWorkerId: row.locked_by,
        });
      }

      const updated = await client.query<Record<string, unknown>>(
        `UPDATE jobs
         SET locked_at = NOW(),
             updated_at = NOW()
         WHERE id = $1
           AND tenant_id = $2
           AND status = 'running'
           AND locked_by = $3
           AND locked_at IS NOT NULL
           AND locked_at >= NOW() - INTERVAL '10 minutes'
         RETURNING *`,
        [jobId, requiredTenant, validWorkerId],
      );
      if (!updated.rows[0]) {
        throw new JobLeaseError({
          jobId,
          reason: 'lease_expired',
          expectedWorkerId: validWorkerId,
          actualWorkerId: row.locked_by,
        });
      }
      await client.query('COMMIT');
      return this.mapJobRow(updated.rows[0]);
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async completeJob(
    tenantId: string,
    jobId: string,
    result?: unknown,
    workerId?: string,
  ): Promise<void> {
    const requiredTenant = parseRequiredTenantId(tenantId);
    if (!requiredTenant) {
      throw new Error(`Job ${jobId} not found`);
    }

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const res = await client.query<{
        status: JobStatus;
        locked_by: string | null;
        locked_at: Date | null;
        lease_expired: boolean;
      }>(
        `SELECT status,
                locked_by,
                locked_at,
                (locked_at IS NOT NULL AND locked_at < NOW() - INTERVAL '10 minutes') AS lease_expired
         FROM jobs
         WHERE id = $1 AND tenant_id = $2
         FOR UPDATE`,
        [jobId, requiredTenant],
      );
      if (res.rows.length === 0) {
        throw new Error(`Job ${jobId} not found`);
      }
      const row = res.rows[0];
      if (row.status === 'completed') {
        // Legacy no-workerId compatibility path: immutable no-op preserving original result.
        if (workerId === undefined) {
          await client.query('COMMIT');
          return;
        }
        assertValidJobWorkerId(workerId, jobId);
        throw new JobTransitionError(jobId, 'completed', 'completed');
      }
      if (row.status !== 'running') {
        throw new JobTransitionError(jobId, row.status, 'completed');
      }

      // Normal running-job completion strictly requires valid worker ownership and live lease.
      const validWorkerId = assertValidJobWorkerId(workerId, jobId);
      if (!row.locked_by || !row.locked_at) {
        throw new JobLeaseError({ jobId, reason: 'not_locked', expectedWorkerId: validWorkerId });
      }
      if (row.locked_by !== validWorkerId) {
        throw new JobLeaseError({
          jobId,
          reason: 'worker_mismatch',
          expectedWorkerId: validWorkerId,
          actualWorkerId: row.locked_by,
        });
      }
      if (row.lease_expired) {
        throw new JobLeaseError({
          jobId,
          reason: 'lease_expired',
          expectedWorkerId: validWorkerId,
          actualWorkerId: row.locked_by,
        });
      }

      const serializedResult = result !== undefined ? JSON.stringify(result) : null;
      const updated = await client.query(
        `UPDATE jobs
         SET status = 'completed',
             result = $1::jsonb,
             locked_at = NULL,
             locked_by = NULL,
             updated_at = NOW()
         WHERE id = $2
           AND tenant_id = $3
           AND status = 'running'
           AND locked_by = $4
           AND locked_at IS NOT NULL
           AND locked_at >= NOW() - INTERVAL '10 minutes'`,
        [serializedResult, jobId, requiredTenant, validWorkerId],
      );
      if (!updated.rowCount) {
        throw new JobLeaseError({
          jobId,
          reason: 'lease_expired',
          expectedWorkerId: validWorkerId,
          actualWorkerId: row.locked_by,
        });
      }
      await client.query('COMMIT');
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async failJob(
    tenantId: string,
    jobId: string,
    error: string,
    retryable = true,
    retryDelayMs?: number,
    workerId?: string,
  ): Promise<void> {
    const requiredTenant = parseRequiredTenantId(tenantId);
    if (!requiredTenant) {
      throw new Error(`Job ${jobId} not found`);
    }
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const res = await client.query<{
        status: JobStatus;
        attempts: number;
        max_attempts: number;
        locked_by: string | null;
        locked_at: Date | null;
        lease_expired: boolean;
      }>(
        `SELECT status,
                attempts,
                max_attempts,
                locked_by,
                locked_at,
                (locked_at IS NOT NULL AND locked_at < NOW() - INTERVAL '10 minutes') AS lease_expired
         FROM jobs
         WHERE id = $1 AND tenant_id = $2
         FOR UPDATE`,
        [jobId, requiredTenant],
      );
      if (res.rows.length === 0) {
        throw new Error(`Job ${jobId} not found`);
      }
      const row = res.rows[0];
      if (row.status !== 'running') {
        throw new JobTransitionError(jobId, row.status, retryable ? 'queued' : 'failed');
      }

      // Normal running-job failure strictly requires valid worker ownership and live lease.
      const validWorkerId = assertValidJobWorkerId(workerId, jobId);
      if (!row.locked_by || !row.locked_at) {
        throw new JobLeaseError({ jobId, reason: 'not_locked', expectedWorkerId: validWorkerId });
      }
      if (row.locked_by !== validWorkerId) {
        throw new JobLeaseError({
          jobId,
          reason: 'worker_mismatch',
          expectedWorkerId: validWorkerId,
          actualWorkerId: row.locked_by,
        });
      }
      if (row.lease_expired) {
        throw new JobLeaseError({
          jobId,
          reason: 'lease_expired',
          expectedWorkerId: validWorkerId,
          actualWorkerId: row.locked_by,
        });
      }

      const attempts = Number(row.attempts);
      const maxAttempts = Number(row.max_attempts);
      let updated: { rowCount: number | null };
      if (retryable && attempts < maxAttempts) {
        const delayMs = calculateJobRetryDelayMs(attempts, retryDelayMs);
        updated = await client.query(
          `UPDATE jobs
           SET status = 'queued',
               error = $1,
               run_after = NOW() + ($2::text || ' milliseconds')::interval,
               locked_at = NULL,
               locked_by = NULL,
               updated_at = NOW()
           WHERE id = $3
             AND tenant_id = $4
             AND status = 'running'
             AND locked_by = $5
             AND locked_at IS NOT NULL
             AND locked_at >= NOW() - INTERVAL '10 minutes'`,
          [error, String(delayMs), jobId, requiredTenant, validWorkerId],
        );
      } else {
        updated = await client.query(
          `UPDATE jobs
           SET status = 'failed',
               error = $1,
               locked_at = NULL,
               locked_by = NULL,
               updated_at = NOW()
           WHERE id = $2
             AND tenant_id = $3
             AND status = 'running'
             AND locked_by = $4
             AND locked_at IS NOT NULL
             AND locked_at >= NOW() - INTERVAL '10 minutes'`,
          [error, jobId, requiredTenant, validWorkerId],
        );
      }
      if (!updated.rowCount) {
        throw new JobLeaseError({
          jobId,
          reason: 'lease_expired',
          expectedWorkerId: validWorkerId,
          actualWorkerId: row.locked_by,
        });
      }
      await client.query('COMMIT');
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Transaction may already be rolled back on error.
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async saveScanResult(tenantId: string, repositoryId: string, result: RepositoryScanResult): Promise<void> {
    const repo = await this.getRepository(tenantId, repositoryId);
    if (!repo) {
      throw new Error(`Repository ${repositoryId} not found for tenant ${tenantId}`);
    }
    const jobId = `job_scan_${crypto.randomUUID()}`;
    const now = new Date().toISOString();
    await this.pool.query(
      `INSERT INTO jobs (id, tenant_id, repository_id, type, status, payload, result, updated_at)
       VALUES ($1, $2, $3, 'scan_dependencies', 'completed', $4, $5, $6)`,
      [
        jobId,
        tenantId,
        repositoryId,
        JSON.stringify({ repositoryId, scannedAt: result.scannedAt }),
        JSON.stringify(result),
        now,
      ],
    );
  }

  async getLatestScanResult(tenantId: string, repositoryId: string): Promise<RepositoryScanResult | null> {
    const res = await this.pool.query(
      `SELECT result FROM jobs
       WHERE tenant_id = $1 AND repository_id = $2 AND type = 'scan_dependencies' AND status = 'completed'
       ORDER BY created_at DESC LIMIT 1`,
      [tenantId, repositoryId],
    );
    if (res.rows.length === 0 || !res.rows[0].result) return null;
    const raw = res.rows[0].result;
    return typeof raw === 'string' ? JSON.parse(raw) : (raw as RepositoryScanResult);
  }
}
