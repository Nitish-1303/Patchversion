-- ============================================================================
-- Patchversion / TryPatchBay PostgreSQL Schema Migration 007
-- Durable delivery_operations enrichment for S5 (leases, reconcile budget,
-- terminal/manual-review statuses). Alters the table created by migration 006.
--
-- Does NOT modify migration 006. Does not change quota plan limits, claim
-- exclusivity, RLS helpers, or isolation semantics.
-- Runtime writers/recoverer are out of scope for S5.0 — schema foundation only.
-- Never auto-close/delete remote GitHub PRs or branches.
-- ============================================================================

-- 1. Durable operation columns (idempotent ADD COLUMN)
ALTER TABLE delivery_operations
  ADD COLUMN IF NOT EXISTS worker_id TEXT;

ALTER TABLE delivery_operations
  ADD COLUMN IF NOT EXISTS lease_expires_at TIMESTAMPTZ;

ALTER TABLE delivery_operations
  ADD COLUMN IF NOT EXISTS attempt_count INT;

ALTER TABLE delivery_operations
  ADD COLUMN IF NOT EXISTS next_retry_at TIMESTAMPTZ;

ALTER TABLE delivery_operations
  ADD COLUMN IF NOT EXISTS max_attempts INT;

ALTER TABLE delivery_operations
  ADD COLUMN IF NOT EXISTS reconcile_attempt_count INT;

ALTER TABLE delivery_operations
  ADD COLUMN IF NOT EXISTS max_reconcile_attempts INT;

ALTER TABLE delivery_operations
  ADD COLUMN IF NOT EXISTS idempotency_key TEXT;

ALTER TABLE delivery_operations
  ADD COLUMN IF NOT EXISTS github_installation_id BIGINT;

ALTER TABLE delivery_operations
  ADD COLUMN IF NOT EXISTS expected_commit_sha TEXT;

ALTER TABLE delivery_operations
  ADD COLUMN IF NOT EXISTS reservation_id VARCHAR(128);

ALTER TABLE delivery_operations
  ADD COLUMN IF NOT EXISTS period_start TIMESTAMPTZ;

ALTER TABLE delivery_operations
  ADD COLUMN IF NOT EXISTS last_error_code TEXT;

ALTER TABLE delivery_operations
  ADD COLUMN IF NOT EXISTS reconcile_status VARCHAR(32);

ALTER TABLE delivery_operations
  ADD COLUMN IF NOT EXISTS github_request_phase VARCHAR(32);

-- 2. Backfill defaults for any pre-existing stub rows (table unused at S5.0)
UPDATE delivery_operations
SET
  attempt_count = COALESCE(attempt_count, 0),
  max_attempts = COALESCE(max_attempts, 8),
  reconcile_attempt_count = COALESCE(reconcile_attempt_count, 0),
  max_reconcile_attempts = COALESCE(max_reconcile_attempts, 8),
  reconcile_status = COALESCE(reconcile_status, 'none'),
  github_request_phase = COALESCE(github_request_phase, 'none'),
  idempotency_key = COALESCE(
    idempotency_key,
    'tenant:' || tenant_id || ':patch:' || patch_id || ':delivery'
  );

-- 3. NOT NULL + defaults for budget/status columns
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'delivery_operations'
      AND column_name = 'attempt_count'
      AND is_nullable = 'YES'
  ) THEN
    ALTER TABLE delivery_operations
      ALTER COLUMN attempt_count SET DEFAULT 0,
      ALTER COLUMN attempt_count SET NOT NULL;
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'delivery_operations'
      AND column_name = 'max_attempts'
      AND is_nullable = 'YES'
  ) THEN
    ALTER TABLE delivery_operations
      ALTER COLUMN max_attempts SET DEFAULT 8,
      ALTER COLUMN max_attempts SET NOT NULL;
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'delivery_operations'
      AND column_name = 'reconcile_attempt_count'
      AND is_nullable = 'YES'
  ) THEN
    ALTER TABLE delivery_operations
      ALTER COLUMN reconcile_attempt_count SET DEFAULT 0,
      ALTER COLUMN reconcile_attempt_count SET NOT NULL;
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'delivery_operations'
      AND column_name = 'max_reconcile_attempts'
      AND is_nullable = 'YES'
  ) THEN
    ALTER TABLE delivery_operations
      ALTER COLUMN max_reconcile_attempts SET DEFAULT 8,
      ALTER COLUMN max_reconcile_attempts SET NOT NULL;
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'delivery_operations'
      AND column_name = 'idempotency_key'
      AND is_nullable = 'YES'
  ) THEN
    ALTER TABLE delivery_operations
      ALTER COLUMN idempotency_key SET NOT NULL;
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'delivery_operations'
      AND column_name = 'reconcile_status'
      AND is_nullable = 'YES'
  ) THEN
    ALTER TABLE delivery_operations
      ALTER COLUMN reconcile_status SET DEFAULT 'none',
      ALTER COLUMN reconcile_status SET NOT NULL;
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'delivery_operations'
      AND column_name = 'github_request_phase'
      AND is_nullable = 'YES'
  ) THEN
    ALTER TABLE delivery_operations
      ALTER COLUMN github_request_phase SET DEFAULT 'none',
      ALTER COLUMN github_request_phase SET NOT NULL;
  END IF;
END
$$;

-- 4. Expand status CHECK (006 five values + failed_terminal + unresolved_manual_review)
ALTER TABLE delivery_operations
  DROP CONSTRAINT IF EXISTS delivery_operations_status_check;

ALTER TABLE delivery_operations
  ADD CONSTRAINT delivery_operations_status_check
  CHECK (status IN (
    'claimed',
    'remote_branch_ensured',
    'remote_pr_opened',
    'local_persisted',
    'failed_needs_reconcile',
    'failed_terminal',
    'unresolved_manual_review'
  ));

-- 5. Reconcile status + GitHub phase CHECKs (idempotent replace)
ALTER TABLE delivery_operations
  DROP CONSTRAINT IF EXISTS delivery_operations_reconcile_status_check;

ALTER TABLE delivery_operations
  ADD CONSTRAINT delivery_operations_reconcile_status_check
  CHECK (reconcile_status IN (
    'none',
    'matched',
    'mismatched',
    'not_found',
    'auth_lost',
    'inconclusive'
  ));

ALTER TABLE delivery_operations
  DROP CONSTRAINT IF EXISTS delivery_operations_github_request_phase_check;

ALTER TABLE delivery_operations
  ADD CONSTRAINT delivery_operations_github_request_phase_check
  CHECK (github_request_phase IN (
    'none',
    'creating_branch',
    'committing',
    'creating_pr'
  ));

-- 6. Unique idempotency key (preserve uq_delivery_operations_tenant_patch from 006)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_namespace n ON n.oid = c.connamespace
    WHERE c.conname = 'uq_delivery_operations_idempotency_key'
      AND n.nspname = current_schema()
  ) THEN
    ALTER TABLE delivery_operations
      ADD CONSTRAINT uq_delivery_operations_idempotency_key UNIQUE (idempotency_key);
  END IF;
END
$$;

-- 7. Optional FK to pr_quota_reservations (006 table); SET NULL on reservation delete
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_namespace n ON n.oid = c.connamespace
    WHERE c.conname = 'delivery_operations_reservation_id_fkey'
      AND n.nspname = current_schema()
  ) THEN
    ALTER TABLE delivery_operations
      ADD CONSTRAINT delivery_operations_reservation_id_fkey
      FOREIGN KEY (reservation_id) REFERENCES pr_quota_reservations(id) ON DELETE SET NULL;
  END IF;
END
$$;

-- 8. Partial unique: at most one non-terminal operation per finding
CREATE UNIQUE INDEX IF NOT EXISTS uq_delivery_operations_active_finding
  ON delivery_operations (finding_id)
  WHERE status NOT IN (
    'local_persisted',
    'failed_terminal',
    'unresolved_manual_review'
  );

-- 9. Recoverer / reconcile lookup indexes
CREATE INDEX IF NOT EXISTS idx_delivery_operations_recoverer
  ON delivery_operations (status, lease_expires_at, next_retry_at);

CREATE INDEX IF NOT EXISTS idx_delivery_operations_tenant_repo_branch
  ON delivery_operations (tenant_id, repository_id, branch_name);

-- 10. Preserve 006 RLS (re-assert; do not drop policy)
ALTER TABLE delivery_operations ENABLE ROW LEVEL SECURITY;
ALTER TABLE delivery_operations FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_policies
    WHERE schemaname = current_schema()
      AND tablename = 'delivery_operations'
      AND policyname = 'delivery_operations_tenant_isolation'
  ) THEN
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
  END IF;
END
$$;

-- 11. Reaffirm grants for application role when present (006 already granted)
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'patchbay_app') THEN
    GRANT ALL ON TABLE delivery_operations TO patchbay_app;
  END IF;
END
$$;
