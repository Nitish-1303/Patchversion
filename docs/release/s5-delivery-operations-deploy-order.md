# S5 Delivery Operations — Deploy Order

**Status:** S5.0 schema foundation (migration 007). Runtime recoverer is **not** enabled in S5.0.

## Order (mandatory)

1. **Apply migration 006** (`finding_delivery_and_quota`) — finding exclusivity, `pr_quota_reservations`, base `delivery_operations` + RLS/grants.
2. **Apply migration 007** (`delivery_operations_durable`) — ALTER `delivery_operations` with leases, reconcile budget, expanded statuses, indexes. Does **not** rewrite 006.
3. **Enable the periodic recoverer** only after 007 is applied and the S5.1+ runtime that writes/leases operations is deployed.

Do not enable the recoverer against a database that has 006 without 007, or against 007 without an app build that understands the new columns.

## Recoverer interval (config)

| Variable | Default | Meaning |
|---|---|---|
| `PATCHBAY_DELIVERY_RECOVERER_INTERVAL_MS` | `60000` | How often the periodic delivery recoverer wakes (milliseconds). |

Documented here for deploy readiness; the recoverer process itself ships in a later S5 slice (not S5.0).

Optional future knobs (not required for S5.0): operation lease TTL and `max_reconcile_attempts` (schema defaults to 8).

## Safety reminders

- Never automatically close or delete remote GitHub PRs or branches.
- Recoverable delivery operations retain quota reservations; claim TTL expiry alone must not release quota (runtime in S5.1+).
- Webhook-assisted reconciliation is **out of S5**; separate reviewed milestone.
- Ambiguous GitHub create timeouts must not immediately re-POST; empty immediate GET is not proof of absence (runtime in S5.4+).

## Rollback

1. Disable / stop the recoverer process.
2. Leave tables in place (do not drop `delivery_operations` or roll back 006/007 casually).
3. Orphan remote PRs remain for manual ops review (`unresolved_manual_review`).
