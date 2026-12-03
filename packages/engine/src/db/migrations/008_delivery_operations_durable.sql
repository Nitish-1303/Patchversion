-- Durable, lease-fenced GitHub delivery operations.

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
  worker_id TEXT,
  lease_expires_at TIMESTAMPTZ,
  attempt_count INT NOT NULL DEFAULT 0,
  max_attempts INT NOT NULL DEFAULT 8,
  next_retry_at TIMESTAMPTZ,
  reconcile_attempt_count INT NOT NULL DEFAULT 0,
  max_reconcile_attempts INT NOT NULL DEFAULT 8,
  idempotency_key TEXT NOT NULL,
  github_installation_id BIGINT,
  expected_commit_sha TEXT,
  reservation_id VARCHAR(128),
  period_start TIMESTAMPTZ,
  last_error TEXT,
  last_error_code TEXT,
  reconcile_status VARCHAR(32) NOT NULL DEFAULT 'none',
  github_request_phase VARCHAR(32) NOT NULL DEFAULT 'none',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_delivery_operations_tenant_patch UNIQUE (tenant_id, patch_id),
  CONSTRAINT uq_delivery_operations_idempotency_key UNIQUE (idempotency_key),
  CONSTRAINT delivery_operations_status_check CHECK (status IN (
    'claimed',
    'remote_branch_ensured',
    'remote_pr_opened',
    'local_persisted',
    'failed_needs_reconcile',
    'failed_terminal',
    'unresolved_manual_review'
  )),
  CONSTRAINT delivery_operations_reconcile_status_check CHECK (reconcile_status IN (
    'none',
    'matched',
    'mismatched',
    'not_found',
    'auth_lost',
    'inconclusive'
  )),
  CONSTRAINT delivery_operations_github_request_phase_check CHECK (github_request_phase IN (
    'none',
    'creating_branch',
    'committing',
    'creating_pr'
  ))
);

CREATE INDEX IF NOT EXISTS idx_delivery_operations_tenant_finding
  ON delivery_operations (tenant_id, finding_id);

CREATE INDEX IF NOT EXISTS idx_delivery_operations_status
  ON delivery_operations (status);

ALTER TABLE delivery_operations ENABLE ROW LEVEL SECURITY;
ALTER TABLE delivery_operations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS delivery_operations_tenant_isolation ON delivery_operations;
CREATE POLICY delivery_operations_tenant_isolation ON delivery_operations
  FOR ALL
  USING (patchbay_is_admin() OR tenant_id = patchbay_current_tenant_id())
  WITH CHECK (patchbay_is_admin() OR tenant_id = patchbay_current_tenant_id());
