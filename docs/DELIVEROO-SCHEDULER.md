# Deliveroo scheduler

`POST /api/config?scheduler=deliveroo`. Starts the existing Deliveroo Operations and Ratings workflows on `main`. Disabled unless `DELIVEROO_SCHEDULER_ENABLED=1`; while disabled it makes no database or GitHub call. The collector is unchanged and its native schedules stay off (`DELIVEROO_COLLECTOR_ENABLED=0`).

| Dubai | UTC window | Tick |
|---|---|---|
| 09:00 | 05:00-05:10 | primary |
| 09:10 | 05:10-05:20 | fallback |

Outside the window the answer is `NOT_DUE`. 09:00 is a pilot time: when the portal's figures for the previous day are final is not proven.

## Rules

- Operations is sent first, then Ratings. Each workflow is judged on its own.
- A workflow with any run on `main` since Dubai midnight (manual and failed runs included, skipped native schedules excluded) is not started.
- Nothing is sent while a collector run is queued or active on any branch.
- Dispatches carry no inputs. The request ends after sending; it never waits for a run.
- Nothing is collected again automatically. Only a rate-limited or certainly unsent dispatch (`DEFERRED`) may be sent by a later tick.

## Duplicate prevention

GitHub's run list alone cannot stop concurrent requests or show a run that was just created. Each dispatch is therefore claimed first in `dashboard_deliveroo_scheduler`, one row per Dubai business date (the day of the tick) and workflow; the primary key makes the claim atomic. Apply `docs/deliveroo-scheduler.sql` manually before enabling. RCC never creates the table: without it the answer is `503 LEDGER_NOT_MIGRATED` and nothing is sent.

States: `DISPATCHING` claimed, `ACCEPTED` sent, `UNKNOWN` may have been sent, `REJECTED` refused, `DEFERRED` certainly not sent. Only `DEFERRED` can be claimed again. Do not delete the current day's rows.

## Answers

`200` done or sent · `202` a run is active · `503` needs a person (`REVIEW_REQUIRED`, with the run id where known) or the check itself failed. Failed runs appear as `RUN_FAILURE`, `RUN_CANCELLED` or similar at 09:10, so cron-job.org records a failed call.

Limits: if the fallback itself starts a run, or a run is still active at 09:10 (`202`), no later tick checks its result. If cron-job.org stops calling, nothing reports it. A manual run started seconds before a tick may not be listed yet and can be duplicated. GitHub does not guarantee the start order of queued runs.

## Configuration

- `DELIVEROO_SCHEDULER_ENABLED`: `1` to enable; anything else is off.
- `DELIVEROO_SCHEDULER_SECRET`: 32-512 characters, sent as `Authorization: Bearer ...`. The only value cron-job.org receives.
- `DELIVEROO_GITHUB_DISPATCH_TOKEN`: fine-grained token for the Deliveroo collector repository only, Actions read and write.

cron-job.org: one POST job, `0,10 9 * * *`, `Asia/Dubai`, automatic retries off, failure notifications on.

Vercel applies changed values only to a new deployment, so turning the flag on or off needs a redeploy.

Rollback: disable the cron-job.org job first (immediate), then set the flag to `0` and redeploy.
