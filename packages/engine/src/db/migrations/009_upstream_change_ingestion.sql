-- Durable normalized upstream change ingestion foundation.

ALTER TABLE watch_targets
  ADD COLUMN IF NOT EXISTS last_successful_observation_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS upstream_changes (
  id VARCHAR(128) PRIMARY KEY,
  tenant_id VARCHAR(128) NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  watch_target_id VARCHAR(128) NOT NULL REFERENCES watch_targets(id) ON DELETE CASCADE,
  provider VARCHAR(32) NOT NULL,
  identity TEXT NOT NULL,
  from_version TEXT NOT NULL,
  to_version TEXT NOT NULL,
  detected_at TIMESTAMPTZ NOT NULL,
  observed_at TIMESTAMPTZ NOT NULL,
  source VARCHAR(32) NOT NULL,
  source_url TEXT NOT NULL,
  raw_notes TEXT NOT NULL DEFAULT '',
  classification JSONB NOT NULL,
  severity VARCHAR(32) NOT NULL,
  idempotency_key TEXT NOT NULL,
  ingestion_status VARCHAR(32) NOT NULL DEFAULT 'normalized',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_upstream_changes_tenant_observation UNIQUE (tenant_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_upstream_changes_tenant_observed
  ON upstream_changes(tenant_id, observed_at DESC);
CREATE INDEX IF NOT EXISTS idx_upstream_changes_target
  ON upstream_changes(watch_target_id);

ALTER TABLE upstream_changes ENABLE ROW LEVEL SECURITY;
ALTER TABLE upstream_changes FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS upstream_changes_tenant_isolation ON upstream_changes;
CREATE POLICY upstream_changes_tenant_isolation ON upstream_changes
  FOR ALL
  USING (patchbay_is_admin() OR tenant_id = patchbay_current_tenant_id())
  WITH CHECK (patchbay_is_admin() OR tenant_id = patchbay_current_tenant_id());
