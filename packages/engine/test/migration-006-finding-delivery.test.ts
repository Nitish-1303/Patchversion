import fs from 'fs';
import path from 'path';
import {
  loadMigrationFiles,
  CANONICAL_TABLES,
  runMigrations,
} from '../src/db/migration-runner';
import {
  FindingDeliveryPreflightError,
  runFindingDeliveryMigrationPreflight,
} from '../src/db/finding-delivery-preflight';
import { Pool } from 'pg';

describe('Migration 006 finding delivery + quota schema foundation', () => {
  const migrationsDir = path.resolve(__dirname, '../src/db/migrations');
  const schemaPath = path.resolve(__dirname, '../src/db/schema.sql');

  test('006 remains present, unique, and agrees with schema.sql for S3 markers', () => {
    const files = loadMigrationFiles();
    const versions = files.map((f) => f.version);
    expect(versions).toContain('006');
    expect(versions.filter((v) => v === '006')).toHaveLength(1);
    // S5.0 adds 007 after 006; 006 must stay frozen and still create the base table.
    expect(versions).toContain('007');
    expect(versions.indexOf('006')).toBeLessThan(versions.indexOf('007'));

    const mig = files.find((f) => f.version === '006')!;
    expect(mig.name).toBe('finding_delivery_and_quota');
    expect(mig.checksum).toMatch(/^[a-f0-9]{64}$/);

    const schema = fs.readFileSync(schemaPath, 'utf8');
    const migrationSql = mig.sql;

    for (const marker of [
      'pr_quota_reservations',
      'delivery_operations',
      'uq_pull_requests_finding_id',
      'uq_delivery_claims_active_finding',
      'idx_pr_quota_reservations_tenant_period_status',
      'uq_delivery_operations_tenant_patch',
    ]) {
      expect(schema).toContain(marker);
      expect(migrationSql).toContain(marker);
    }

    expect(migrationSql).toContain('PREFLIGHT_DUPLICATE_FINDING_PRS');
    expect(migrationSql).toContain('PREFLIGHT_CONFLICTING_ACTIVE_CLAIMS');
    expect(migrationSql).toContain('PREFLIGHT_DELIVERY_CLAIMS_MISSING_FINDING_ID');
    expect(migrationSql).toContain("n.nspname = current_schema()");
    expect(migrationSql).toContain('never been applied to any');
    expect(CANONICAL_TABLES).toEqual(
      expect.arrayContaining(['pr_quota_reservations', 'delivery_operations']),
    );
  });

  test('clean-database migration apply records 006 via runner (mock pool)', async () => {
    const files = loadMigrationFiles();
    const appliedSql: string[] = [];

    const mockClient = {
      query: jest.fn(async (text: string) => {
        appliedSql.push(text);
        if (text.includes('SELECT version, name, checksum, applied_at FROM schema_migrations')) {
          // Simulate 001-005 already applied; 006 pending
          return {
            rows: files
              .filter((f) => f.version !== '006')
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
    expect(report.applied).toEqual(['006']);
    expect(report.alreadyApplied).toEqual(
      files.filter((f) => f.version !== '006').map((f) => f.version),
    );

    const executedMigration = appliedSql.find((q) =>
      q.includes('CREATE TABLE IF NOT EXISTS pr_quota_reservations'),
    );
    expect(executedMigration).toBeDefined();
    expect(executedMigration).toContain('PREFLIGHT_DUPLICATE_FINDING_PRS');
  });

  test('preflight passes on clean empty tables', async () => {
    const client = {
      query: jest.fn(async (text: string) => {
        if (text.includes('finding_id IS NULL')) {
          return { rows: [{ cnt: 0 }] };
        }
        return { rows: [] };
      }),
    };

    await expect(runFindingDeliveryMigrationPreflight(client)).resolves.toBeUndefined();
    expect(client.query).toHaveBeenCalledTimes(3);
  });

  test('preflight fails closed on duplicate finding PRs with actionable diagnostics', async () => {
    const client = {
      query: jest.fn(async (text: string) => {
        if (text.includes('finding_id IS NULL')) {
          return { rows: [{ cnt: 0 }] };
        }
        if (text.includes('FROM pull_requests')) {
          return {
            rows: [
              {
                finding_id: 'finding_dup',
                cnt: 2,
                pr_ids: '{pr_a,pr_b}',
              },
            ],
          };
        }
        return { rows: [] };
      }),
    };

    await expect(runFindingDeliveryMigrationPreflight(client)).rejects.toMatchObject({
      code: 'PREFLIGHT_DUPLICATE_FINDING_PRS',
    });
    await expect(runFindingDeliveryMigrationPreflight(client)).rejects.toThrow(
      /Manual cleanup required/,
    );
  });

  test('preflight fails closed on conflicting active claims with actionable diagnostics', async () => {
    const client = {
      query: jest.fn(async (text: string) => {
        if (text.includes('finding_id IS NULL')) {
          return { rows: [{ cnt: 0 }] };
        }
        if (text.includes('FROM pull_requests')) {
          return { rows: [] };
        }
        if (text.includes('FROM delivery_claims') && text.includes("status = 'active'")) {
          return {
            rows: [
              {
                finding_id: 'finding_race',
                cnt: 2,
                claim_ids: '{claim_1,claim_2}',
                patch_ids: '{patch_a,patch_b}',
              },
            ],
          };
        }
        return { rows: [] };
      }),
    };

    try {
      await runFindingDeliveryMigrationPreflight(client);
      throw new Error('expected preflight to throw');
    } catch (err) {
      expect(err).toBeInstanceOf(FindingDeliveryPreflightError);
      const typed = err as FindingDeliveryPreflightError;
      expect(typed.code).toBe('PREFLIGHT_CONFLICTING_ACTIVE_CLAIMS');
      expect(typed.message).toMatch(/Release or complete stale claims/);
      expect(typed.message).toContain('finding_race');
    }
  });

  test('migration 006 file exists only once on disk', () => {
    const matches = fs
      .readdirSync(migrationsDir)
      .filter((f) => f.startsWith('006_') && f.endsWith('.sql'));
    expect(matches).toEqual(['006_finding_delivery_and_quota.sql']);
  });
});
