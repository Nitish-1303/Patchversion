-- Forward hardening for SECURITY DEFINER tenant-context functions.
-- Pin privileged name resolution so callers cannot influence function search paths.

ALTER FUNCTION patchbay_set_tenant_context(TEXT, TEXT)
  SET search_path = pg_catalog, public;

ALTER FUNCTION patchbay_set_session_context(TEXT)
  SET search_path = pg_catalog, public;

ALTER FUNCTION patchbay_set_admin_context(TEXT)
  SET search_path = pg_catalog, public;

ALTER FUNCTION patchbay_is_admin()
  SET search_path = pg_catalog, public;

ALTER FUNCTION patchbay_current_tenant_id()
  SET search_path = pg_catalog, public;
