import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import {
  loadMigrationFiles,
  CANONICAL_TABLES,
  runMigrations,
} from '../src/db/migration-runner';
import { Pool } from 'pg';
import type {
  DeliveryOperationStatus,
  DeliveryReconcileStatus,
  DeliveryGithubRequestPhase,
} from '@patchversion/shared';

const APPROVED_STATUSES: DeliveryOperationStatus[] = [
  'claimed',
  'remote_branch_ensured',
  'remote_pr_opened',
  'local_persisted',
  'failed_needs_reconcile',
  'failed_terminal',
  'unresolved_manual_review',
];

const APPROVED_RECONCILE: DeliveryReconcileStatus[] = [
  'none',
  'matched',
  'mismatched',
  'not_found',
  'auth_lost',
  'inconclusive',
];

const APPROVED_PHASES: DeliveryGithubRequestPhase[] = [
  'none',
  'creating_branch',
  'committing',
  'creating_pr',
];

describe('Migration 007 delivery_operations durable enrichment', () => {
  const migrationsDir = path.resolve(__dirname, '../src/db/migrations');
  const schemaPath = path.resolve(__dirname, '../src/db/schema.sql');
  const mig006Path = path.join(migrationsDir, '006_finding_delivery_and_quota.sql');
  const mig007Path = path.join(migrationsDir, '007_delivery_operations_durable.sql');

  test('007 is latest version and alters the 006 delivery_operations table', () => {
    const files = loadMigrationFiles();
    const versions = files.map((f) => f.version);
    expect(versions).toContain('006');
    expect(versions).toContain('007');
    expect(versions.filter((v) => v === '007')).toHaveLength(1);
    expect(versions[versions.length - 1]).toBe('007');

    const mig006 = files.find((f) => f.version === '006')!;
    const mig007 = files.find((f) => f.version === '007')!;
    expect(mig007.name).toBe('delivery_operations_durable');
    expect(mig007.checksum).toMatch(/^[a-f0-9]{64}$/);

    // 007 must ALTER the table created by 006 — never CREATE TABLE delivery_operations.
    expect(mig006.sql).toContain('CREATE TABLE IF NOT EXISTS delivery_operations');
    expect(mig007.sql).not.toMatch(/CREATE TABLE IF NOT EXISTS delivery_operations/);
    expect(mig007.sql).toContain('ALTER TABLE delivery_operations');
    expect(mig007.sql).toContain('ADD COLUMN IF NOT EXISTS');

    // 006 must remain present and untouched by 007 contents (no rewrite of 006 markers).
    expect(mig007.sql).not.toContain('PREFLIGHT_DUPLICATE_FINDING_PRS');
    expect(fs.existsSync(mig006Path)).toBe(true);
    expect(fs.existsSync(mig007Path)).toBe(true);
  });

  test('007 expands status CHECK to all seven approved statuses', () => {
    const mig007 = loadMigrationFiles().find((f) => f.version === '007')!;
    expect(mig007.sql).toContain('DROP CONSTRAINT IF EXISTS delivery_operations_status_check');
    for (const status of APPROVED_STATUSES) {
      expect(mig007.sql).toContain(`'${status}'`);
    }
  });

  test('007 adds durable columns, constraints, and indexes; preserves RLS/grants', () => {
    const mig007 = loadMigrationFiles().find((f) => f.version === '007')!;
    const sql = mig007.sql;

    for (const col of [
      'worker_id',
      'lease_expires_at',
      'attempt_count',
      'next_retry_at',
      'max_attempts',
      'reconcile_attempt_count',
      'max_reconcile_attempts',
      'idempotency_key',
      'github_installation_id',
      'expected_commit_sha',
      'reservation_id',
      'period_start',
      'last_error_code',
      'reconcile_status',
      'github_request_phase',
    ]) {
      expect(sql).toContain(col);
    }

    expect(sql).toContain('uq_delivery_operations_idempotency_key');
    expect(sql).toContain('uq_delivery_operations_active_finding');
    expect(sql).toContain('idx_delivery_operations_recoverer');
    expect(sql).toContain('idx_delivery_operations_tenant_repo_branch');
    expect(sql).toContain('delivery_operations_reservation_id_fkey');
    expect(sql).toContain('REFERENCES pr_quota_reservations(id)');

    for (const value of APPROVED_RECONCILE) {
      expect(sql).toContain(`'${value}'`);
    }
    for (const value of APPROVED_PHASES) {
      expect(sql).toContain(`'${value}'`);
    }

    // Preserve / re-assert 006 security — never execute DROP POLICY (comments may mention it).
    expect(sql).not.toMatch(/^\s*DROP\s+POLICY\b/im);
    expect(sql).toContain('ENABLE ROW LEVEL SECURITY');
    expect(sql).toContain('FORCE ROW LEVEL SECURITY');
    expect(sql).toContain('delivery_operations_tenant_isolation');
    expect(sql).toContain('GRANT ALL ON TABLE delivery_operations TO patchbay_app');
    expect(sql).toContain('Never auto-close/delete');
  });

  test('schema.sql mirrors 007 end-state (no 006-only status CHECK)', () => {
    const schema = fs.readFileSync(schemaPath, 'utf8');
    const mig007 = loadMigrationFiles().find((f) => f.version === '007')!;

    for (const status of APPROVED_STATUSES) {
      expect(schema).toContain(`'${status}'`);
    }
    for (const marker of [
      'uq_delivery_operations_idempotency_key',
      'uq_delivery_operations_active_finding',
      'idx_delivery_operations_recoverer',
      'idx_delivery_operations_tenant_repo_branch',
      'expected_commit_sha',
      'idempotency_key',
      'reconcile_status',
      'github_request_phase',
      'reservation_id',
    ]) {
      expect(schema).toContain(marker);
      expect(mig007.sql).toContain(marker);
    }

    // Greenfield CREATE must include the expanded status set (not the 006-only five).
    expect(schema).toContain('unresolved_manual_review');
    expect(schema).toContain('failed_terminal');
    expect(CANONICAL_TABLES).toContain('delivery_operations');
  });

  test('shared DeliveryOperation types expose approved status unions', () => {
    // __dirname = packages/engine/test → packages/shared/src/types.ts
    const typesSrc = fs.readFileSync(
      path.resolve(__dirname, '../../shared/src/types.ts'),
      'utf8',
    );
    expect(typesSrc).toContain('export type DeliveryOperationStatus');
    expect(typesSrc).toContain('export interface DeliveryOperationRecord');
    for (const status of APPROVED_STATUSES) {
      expect(typesSrc).toContain(`'${status}'`);
    }
    expect(APPROVED_STATUSES).toHaveLength(7);
    expect(APPROVED_RECONCILE).toContain('inconclusive');
    expect(APPROVED_PHASES).toContain('creating_pr');
  });

  test('runner applies 007 after 006 when both pending (mock pool)', async () => {
    const files = loadMigrationFiles();
    const appliedSql: string[] = [];

    const mockClient = {
      query: jest.fn(async (text: string) => {
        appliedSql.push(text);
        if (text.includes('SELECT version, name, checksum, applied_at FROM schema_migrations')) {
          // 001-005 applied; 006 and 007 pending
          return {
            rows: files
              .filter((f) => f.version !== '006' && f.version !== '007')
              .map((f) => ({
                version: f.version,
                name: f.name,
                checksum: f.checksum,
                applied_at: new Date().toISOString(),
              })),
          };
        }
        return { rows: [] };
      }),
      release: jest.fn(),
    };

    const mockPool = {
      connect: jest.fn(async () => mockClient),
    } as unknown as Pool;

    const report = await runMigrations(mockPool);
    expect(report.success).toBe(true);
    expect(report.applied).toEqual(['006', '007']);

    const altered = appliedSql.find(
      (q) =>
        q.includes('ADD COLUMN IF NOT EXISTS worker_id') ||
        q.includes('uq_delivery_operations_idempotency_key'),
    );
    expect(altered).toBeDefined();
    expect(altered).toContain('ALTER TABLE delivery_operations');
    expect(altered).toContain('unresolved_manual_review');
  });

  test('006 file bytes are stable relative to recorded checksum in loader', () => {
    const onDisk = fs.readFileSync(mig006Path);
    const digest = crypto.createHash('sha256').update(onDisk).digest('hex');
    const mig006 = loadMigrationFiles().find((f) => f.version === '006')!;
    expect(mig006.checksum).toBe(digest);
    // Content SHA-256 baseline from S5.0 start (006 frozen; must not change when adding 007).
    expect(digest).toBe('87bbf7026c527b488d9805353215d961aa90823930c0a3c4d72a75fdfbee20d5');
  });
});
