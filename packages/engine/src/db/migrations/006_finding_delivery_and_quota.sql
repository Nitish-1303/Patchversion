-- ============================================================================
-- Patchversion / TryPatchBay PostgreSQL Schema Migration 006
-- Finding-level delivery exclusivity, monthly PR quota reservations,
-- and durable GitHub delivery operation state.
--
-- Numbered 006 on the agent/p0-draft-pr-api lineage (001…005_github_hardening).
-- Does not change plan quota limits or tenant isolation semantics.
-- Preflight FAIL-CLOSED: duplicate finding PRs or conflicting active claims
-- abort the migration with actionable diagnostics (no silent data rewrite).
-- ============================================================================

-- 1. Add finding_id to delivery_claims and backfill from patches
ALTER TABLE delivery_claims
  ADD COLUMN IF NOT EXISTS finding_id VARCHAR(128);

UPDATE delivery_claims dc
SET finding_id = p.finding_id
FROM patches p
WHERE dc.patch_id = p.id
  AND dc.finding_id IS NULL;

DO $$
DECLARE
  missing_count INT;
BEGIN
  SELECT COUNT(*)::int INTO missing_count
  FROM delivery_claims
  WHERE finding_id IS NULL;

  IF missing_count > 0 THEN
    RAISE EXCEPTION
      'PREFLIGHT_DELIVERY_CLAIMS_MISSING_FINDING_ID: % delivery_claims row(s) could not be backfilled from patches. Repair orphan claims before re-running migration 006.',
      missing_count;
  END IF;
END
$$;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'delivery_claims'
      AND column_name = 'finding_id'
      AND is_nullable = 'YES'
  ) THEN
    ALTER TABLE delivery_claims
      ALTER COLUMN finding_id SET NOT NULL;
  END IF;
END
$$;

-- Checksum note (S3 audit follow-up): migration 006 has never been applied to any
-- shared/hosted database. Editing this file changes the SHA-256 recorded by
-- schema_migrations on first apply; safe only while 006 remains unapplied everywhere.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_namespace n ON n.oid = c.connamespace
    WHERE c.conname = 'delivery_claims_finding_id_fkey'
      AND n.nspname = current_schema()
  ) THEN
    ALTER TABLE delivery_claims
      ADD CONSTRAINT delivery_claims_finding_id_fkey
      FOREIGN KEY (finding_id) REFERENCES findings(id) ON DELETE CASCADE;
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_delivery_claims_finding
  ON delivery_claims (finding_id);

-- 2. Preflight: duplicate local PRs for the same finding (must not silently collapse)
DO $$
DECLARE
  dup_report TEXT;
BEGIN
  SELECT string_agg(
    format('finding_id=%s count=%s pr_ids=%s', finding_id, cnt, pr_ids),
    '; '
  )
  INTO dup_report
  FROM (
    SELECT
      finding_id,
      COUNT(*)::int AS cnt,
      array_agg(id ORDER BY created_at, id)::text AS pr_ids
    FROM pull_requests
    GROUP BY finding_id
    HAVING COUNT(*) > 1
  ) d;

  IF dup_report IS NOT NULL THEN
    RAISE EXCEPTION
      'PREFLIGHT_DUPLICATE_FINDING_PRS: Multiple pull_requests share the same finding_id. Manual cleanup required before UNIQUE(finding_id). Details: %',
      dup_report;
  END IF;
END
$$;

-- 3. Preflight: conflicting active delivery claims on the same finding
DO $$
DECLARE
  claim_report TEXT;
BEGIN
  SELECT string_agg(
    format('finding_id=%s count=%s claim_ids=%s patch_ids=%s', finding_id, cnt, claim_ids, patch_ids),
    '; '
  )
  INTO claim_report
  FROM (
    SELECT
      finding_id,
      COUNT(*)::int AS cnt,
      array_agg(id ORDER BY claimed_at, id)::text AS claim_ids,
      array_agg(patch_id ORDER BY claimed_at, id)::text AS patch_ids
    FROM delivery_claims
    WHERE status = 'active'
    GROUP BY finding_id
    HAVING COUNT(*) > 1
  ) c;

  IF claim_report IS NOT NULL THEN
    RAISE EXCEPTION
      'PREFLIGHT_CONFLICTING_ACTIVE_CLAIMS: Multiple active delivery_claims share the same finding_id. Release or complete stale claims before creating uq_delivery_claims_active_finding. Details: %',
      claim_report;
  END IF;
END
$$;

-- 4. Database-level finding exclusivity
CREATE UNIQUE INDEX IF NOT EXISTS uq_pull_requests_finding_id
  ON pull_requests (finding_id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_delivery_claims_active_finding
  ON delivery_claims (finding_id)
  WHERE status = 'active';

-- 5. Monthly PR quota reservations (enforcement only; plan limits unchanged)
CREATE TABLE IF NOT EXISTS pr_quota_reservations (
  id VARCHAR(128) PRIMARY KEY,
  tenant_id VARCHAR(128) NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  patch_id VARCHAR(128) NOT NULL REFERENCES patches(id) ON DELETE CASCADE,
  period_start TIMESTAMPTZ NOT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'reserved',
  worker_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  committed_at TIMESTAMPTZ,
  CONSTRAINT uq_pr_quota_reservations_patch_period UNIQUE (patch_id, period_start),
  CONSTRAINT pr_quota_reservations_status_check
    CHECK (status IN ('reserved', 'committed', 'released'))
);

CREATE INDEX IF NOT EXISTS idx_pr_quota_reservations_tenant_period_status
  ON pr_quota_reservations (tenant_id, period_start, status, expires_at);

-- 6. Durable GitHub delivery operations (reconcile orphans; no auto-delete)
CREATE TABLE IF NOT EXISTS delivery_operations (
  id VARCHAR(128) PRIMARY KEY,
  tenant_id VARCHAR(128) NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  finding_id VARCHAR(128) NOT NULL REFERENCES findings(id) ON DELETE CASCADE,
  patch_id VARCHAR(128) NOT NULL REFERENCES patches(id) ON DELETE CASCADE,
  repository_id VARCHAR(128) NOT NULL REFERENCES repositories(id) ON DELETE RESTRICT,
  branch_name TEXT NOT NULL,
  status VARCHAR(64) NOT NULL,
  github_pr_number INT,
  github_pr_url TEXT,
  commit_sha TEXT,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_delivery_operations_tenant_patch UNIQUE (tenant_id, patch_id),
  CONSTRAINT delivery_operations_status_check
    CHECK (status IN (
      'claimed',
      'remote_branch_ensured',
      'remote_pr_opened',
      'local_persisted',
      'failed_needs_reconcile'
    ))
);

CREATE INDEX IF NOT EXISTS idx_delivery_operations_tenant_finding
  ON delivery_operations (tenant_id, finding_id);

CREATE INDEX IF NOT EXISTS idx_delivery_operations_status
  ON delivery_operations (status);

-- 7. RLS — follow 004 helper conventions (patchbay_is_admin / patchbay_current_tenant_id)
ALTER TABLE pr_quota_reservations ENABLE ROW LEVEL SECURITY;
ALTER TABLE pr_quota_reservations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS pr_quota_reservations_tenant_isolation ON pr_quota_reservations;
CREATE POLICY pr_quota_reservations_tenant_isolation ON pr_quota_reservations
  FOR ALL
  USING (
    patchbay_is_admin()
    OR tenant_id = patchbay_current_tenant_id()
  )
  WITH CHECK (
    patchbay_is_admin()
    OR tenant_id = patchbay_current_tenant_id()
  );

ALTER TABLE delivery_operations ENABLE ROW LEVEL SECURITY;
ALTER TABLE delivery_operations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS delivery_operations_tenant_isolation ON delivery_operations;
CREATE POLICY delivery_operations_tenant_isolation ON delivery_operations
  FOR ALL
  USING (
    patchbay_is_admin()
    OR tenant_id = patchbay_current_tenant_id()
  )
  WITH CHECK (
    patchbay_is_admin()
    OR tenant_id = patchbay_current_tenant_id()
  );

-- 8. Grants for application role when present (003 granted ALL ON ALL TABLES at that time;
--    new tables created later need explicit grants)
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'patchbay_app') THEN
    GRANT ALL ON TABLE pr_quota_reservations TO patchbay_app;
    GRANT ALL ON TABLE delivery_operations TO patchbay_app;
  END IF;
END
$$;
