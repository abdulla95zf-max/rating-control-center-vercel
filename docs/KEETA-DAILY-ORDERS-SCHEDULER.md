# Keeta Daily Orders scheduler

`POST /api/config?scheduler=keeta`, independent of the Talabat scheduler. Disabled unless `KEETA_SCHEDULER_ENABLED=1`.

| Dubai | UTC window | Slot |
|---|---|---|
| 07:00 (fallback 07:10) | 03:00–03:20 | initial |
| 08:30 (fallback 08:40) | 04:30–04:50 | recovery |

These are pilot times, not proven readiness guarantees. Outside a window the endpoint answers `NOT_DUE` without database or GitHub access.

- Target date: the previous Dubai day, derived from the slot.
- Accounts: only those without settled evidence (exact date and shop set, every shop numeric, at least one positive, observed at or after 07:00 Dubai of the next day).
- At most one initial and one recovery dispatch per date (`dashboard_keeta_scheduler`, see `keeta-scheduler.sql`).
- Recovery is refused when the initial outcome is `UNKNOWN` or `DISPATCHING`.
- Recovery is also refused after a `REJECTED` initial dispatch (authentication, permission, missing workflow or input). A rate-limited or unsent one (`DEFERRED`) is retried.
- After an accepted initial run, only accounts it recorded as `NOT_READY`, `ALL_ZERO_UNCONFIRMED`, `PARTIAL`, `KEPT_EXISTING`, `BUSY` or `TRANSIENT_FAILURE` are retried (`keeta_daily_order_outcomes`). `FAILED` (unknown causes), authentication, scope, configuration and unrecorded outcomes answer `REVIEW_REQUIRED` / `RECOVERY_BLOCKED` (HTTP 503).
- No claim is made while a Daily Orders run is queued or running.

Configuration: `KEETA_SCHEDULER_ENABLED`, `KEETA_SCHEDULER_SECRET` (32–512 characters, sent as `Authorization: Bearer …`), `KEETA_GITHUB_DISPATCH_TOKEN` (Actions write on the Keeta collector repository).

Cron: four exact times cannot be one crontab entry. Use two jobs in Asia/Dubai: `0,10 7 * * *` and `30,40 8 * * *`.
