# Noon Daily Orders scheduler

Initially disabled. It moves the existing Performance collection to an external dispatch so that yesterday is collected after Noon has published it and before the 10:00 Dubai report. It does not add monitored stores and does not touch Talabat, Keeta, Deliveroo or the watchdog.

## Slots (Dubai)

| Ticks | Slot | Window |
| --- | --- | --- |
| 09:32, 09:37 | initial: all daily periods, yesterday first | 09:32 to 09:42 |
| 09:47, 09:52 | recovery: yesterday first, then periods still missing | 09:47 to 09:54 |

`POST /api/config?scheduler=noon` with `Authorization: Bearer <NOON_SCHEDULER_SECRET>`. Outside a window the handler returns `NOT_DUE` without a database or GitHub call. The report date is Dubai yesterday of the slot; the collector refuses any other date.

## Rules

- At most one dispatch per date and slot (`dashboard_noon_scheduler`) and one collector claim (`noon_daily_order_outcomes`). A GitHub rerun is refused.
- Nothing is dispatched when the newest one-day snapshot is already trustworthy: exact configured scope, observed from 09:30, at least one store with orders, no store with sales but no orders. 09:30 is provisional. For the scheduler, the recovery slot, the native skip and the collector guard alike, the snapshot row and its payload must name the same observation time and it must not be in the future; there is no clock-skew allowance.
- A queued or running Performance run of any kind yields `BUSY` without a claim.
- Recovery runs after an initial attempt that was deferred, or accepted and reported `ALL_ZERO_UNCONFIRMED`, `PARTIAL`, `BUSY` or `TRANSIENT_FAILURE`, or when nothing was dispatched at all. An unknown, refused or unreported attempt is never replayed, and a reported non-retryable initial outcome blocks recovery even without a ledger row.
- `TRANSIENT_FAILURE` means HTTP 429, 502, 503 or 504 from a report request, or `BROWSER_START_TIMEOUT`: Chrome did not start in time, before the saved session was used or Noon was contacted. The second case needs the collector change that reports this code (collector PR #8); without it a start timeout ends as `FAILED` and blocks recovery. A request timeout, any other browser failure, a network error, redirect, other status or unknown error is not retried. Neither case adds an attempt: recovery stays one dispatch per date, inside its window, with a `READY` session and no password. A failure of the run outranks withheld evidence.
- The collector does not claim a recovery slot over an open or unknown expiry incident. Whether the session can renew itself is judged under its lock: a session that cannot is recorded as `AUTH_FAILED` without opening a browser or logging in.
- A session `ROTATING` for more than 20 minutes is reported as `REVIEW_REQUIRED` / `SESSION_STUCK`; a newer one is `BUSY`.
- Password login is possible only in the initial slot, with session status `READY` or `UNCERTAIN` and no open expiry incident. Recovery requires `READY` and receives no credentials. The portal has no separate cooldown rule in code; the limit is one initial slot per day.
- A wholly unprocessed (all-zero) yesterday stops periods that include it; after any other rejection each period is collected and judged on its own. Today-only and older periods are always collected.
- Partial evidence is never stored by a guarded run. A completed period keeps the complete copy already saved.
- RCC reports a dashboard request `COMPLETE` only if the newest saved snapshot of the period was complete and ready when observed; otherwise it shows the request as failed. This applies even with the collector guard off.

## Switches

| Where | Name | Effect |
| --- | --- | --- |
| Vercel | `NOON_SCHEDULER_ENABLED=1`, `NOON_SCHEDULER_SECRET` | the endpoint; reuses `NOON_GITHUB_DISPATCH_TOKEN` |
| GitHub variable | `NOON_DAILY_ORDERS_ENABLED=1` | scheduler slots collect; otherwise they end before the session is opened |
| GitHub variable | `NOON_NATIVE_SKIP_HEALTHY_DAY=1` | the native schedule skips before 09:30, while a slot is running, and when the day is complete |
| GitHub variable | `NOON_EVIDENCE_GUARD_ENABLED=1` | manual, dashboard and native runs do not save an unconfirmed all-zero yesterday, or replace trustworthy evidence with inferior evidence; scheduler slots always apply this |

## Activation order

1. Apply `docs/noon-scheduler.sql`.
2. Merge the collector with every variable unset; its behavior is unchanged.
3. Deploy RCC with `NOON_SCHEDULER_ENABLED` unset.
4. Set only the guard variable and watch at least two days.
5. Set the daily orders variable and the Vercel settings, then add the two external jobs (Asia/Dubai, `32,37 9 * * *` and `47,52 9 * * *`), sending them to `https://frb-rcc.vercel.app` so the token never follows a redirect.
6. Leave `NOON_NATIVE_SKIP_HEALTHY_DAY` unset unless decided separately after the pilot.

The native schedule is not a fallback for the 10:00 report: GitHub starts it hours late, and a run that lands before 09:30 collects an unready day (or skips entirely with the variable above). Only the recovery slot backs up the initial one.

## Known limitation

The session lock is a session-level advisory lock on a direct database connection. The collector checks that its own backend still holds it before changing the session, before each collection and before each save, and fails with `BROWSER_SESSION_LOCK_LOST` without taking the lock again. A check cannot cover the moment after it: a lock lost during a password login or a collection is noticed at the next check. `DATABASE_URL` must stay a direct endpoint; through a transaction pooler the check fails every run.

## Rollback

Disable the two external jobs and `NOON_SCHEDULER_ENABLED`, then unset the GitHub variables. The tables stay. Session rotations already made cannot be undone.

## Measure during the pilot

Save time of yesterday, share of days needing recovery, per-store difference between the 09:34 values and the next day's chart (the only way to detect a half-refreshed day), login events, billed Windows minutes, and Neon active time around 09:30 to 10:00.
