-- Finding-level delivery exclusivity and atomic monthly PR quota reservations.

ALTER TABLE delivery_claims
  ADD COLUMN IF NOT EXISTS finding_id VARCHAR(128);

UPDATE delivery_claims dc
SET finding_id = p.finding_id
FROM patches p
WHERE dc.patch_id = p.id
  AND dc.finding_id IS NULL;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM delivery_claims WHERE finding_id IS NULL
  ) THEN
    RAISE EXCEPTION 'PREFLIGHT_DELIVERY_CLAIMS_MISSING_FINDING_ID';
  END IF;
END
$$;

ALTER TABLE delivery_claims
  ALTER COLUMN finding_id SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'delivery_claims_finding_id_fkey'
  ) THEN
    ALTER TABLE delivery_claims
      ADD CONSTRAINT delivery_claims_finding_id_fkey
      FOREIGN KEY (finding_id) REFERENCES findings(id) ON DELETE CASCADE;
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_delivery_claims_finding
  ON delivery_claims (finding_id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_pull_requests_finding_id
  ON pull_requests (finding_id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_delivery_claims_active_finding
  ON delivery_claims (finding_id)
  WHERE status = 'active';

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

ALTER TABLE pr_quota_reservations ENABLE ROW LEVEL SECURITY;
ALTER TABLE pr_quota_reservations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS pr_quota_reservations_tenant_isolation ON pr_quota_reservations;
CREATE POLICY pr_quota_reservations_tenant_isolation ON pr_quota_reservations
  FOR ALL
  USING (patchbay_is_admin() OR tenant_id = patchbay_current_tenant_id())
  WITH CHECK (patchbay_is_admin() OR tenant_id = patchbay_current_tenant_id());
