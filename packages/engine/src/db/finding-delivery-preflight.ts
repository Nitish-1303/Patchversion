/**
 * TypeScript mirror of migration 006 preflight diagnostics.
 * Used by automated tests (and optional tooling) without applying migrations
 * to hosted databases. Migration SQL remains the source of truth at apply time.
 */

export type Queryable = {
  query: (
    text: string,
    params?: unknown[],
  ) => Promise<{ rows: Record<string, unknown>[] }>;
};

export class FindingDeliveryPreflightError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'FindingDeliveryPreflightError';
    this.code = code;
  }
}

/**
 * Fail-closed checks that must pass before UNIQUE(finding_id) / active-claim
 * uniqueness can be applied. Does not rewrite or delete customer data.
 */
export async function runFindingDeliveryMigrationPreflight(
  client: Queryable,
): Promise<void> {
  const missingFindingId = await client.query(
    `SELECT COUNT(*)::int AS cnt
     FROM delivery_claims
     WHERE finding_id IS NULL`,
  );
  const missingCount = Number(missingFindingId.rows[0]?.cnt ?? 0);
  if (missingCount > 0) {
    throw new FindingDeliveryPreflightError(
      'PREFLIGHT_DELIVERY_CLAIMS_MISSING_FINDING_ID',
      `PREFLIGHT_DELIVERY_CLAIMS_MISSING_FINDING_ID: ${missingCount} delivery_claims row(s) could not be backfilled from patches. Repair orphan claims before re-running migration 006.`,
    );
  }

  const duplicatePrs = await client.query(
    `SELECT
       finding_id,
       COUNT(*)::int AS cnt,
       array_agg(id ORDER BY created_at, id)::text AS pr_ids
     FROM pull_requests
     GROUP BY finding_id
     HAVING COUNT(*) > 1`,
  );
  if (duplicatePrs.rows.length > 0) {
    const details = duplicatePrs.rows
      .map(
        (row) =>
          `finding_id=${row.finding_id} count=${row.cnt} pr_ids=${row.pr_ids}`,
      )
      .join('; ');
    throw new FindingDeliveryPreflightError(
      'PREFLIGHT_DUPLICATE_FINDING_PRS',
      `PREFLIGHT_DUPLICATE_FINDING_PRS: Multiple pull_requests share the same finding_id. Manual cleanup required before UNIQUE(finding_id). Details: ${details}`,
    );
  }

  const conflictingClaims = await client.query(
    `SELECT
       finding_id,
       COUNT(*)::int AS cnt,
       array_agg(id ORDER BY claimed_at, id)::text AS claim_ids,
       array_agg(patch_id ORDER BY claimed_at, id)::text AS patch_ids
     FROM delivery_claims
     WHERE status = 'active'
     GROUP BY finding_id
     HAVING COUNT(*) > 1`,
  );
  if (conflictingClaims.rows.length > 0) {
    const details = conflictingClaims.rows
      .map(
        (row) =>
          `finding_id=${row.finding_id} count=${row.cnt} claim_ids=${row.claim_ids} patch_ids=${row.patch_ids}`,
      )
      .join('; ');
    throw new FindingDeliveryPreflightError(
      'PREFLIGHT_CONFLICTING_ACTIVE_CLAIMS',
      `PREFLIGHT_CONFLICTING_ACTIVE_CLAIMS: Multiple active delivery_claims share the same finding_id. Release or complete stale claims before creating uq_delivery_claims_active_finding. Details: ${details}`,
    );
  }
}
