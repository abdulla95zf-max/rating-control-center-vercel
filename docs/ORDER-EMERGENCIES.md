# Emergency order monitoring

## Approved policy (2026-11-19)

The owner approved dashboard **and the existing Telegram chat**. Detect an order-count decline of at least 80% against the preceding seven complete calendar days, with a baseline daily mean of at least 4.5. This allows a quieter baseline day (e.g. six days of 5 and one of 3); it does not require every day to reach 5. This is order decline, not a revenue/profit claim.

Comparison uses exact integers (`current * 35 <= baseline total`), never rounded means. The baseline freezes at onset so persistent outages cannot lower their own threshold. Missing days break confirmed consecutive-day counts and never imply zero or recovery. Valid evidence above the frozen emergency threshold exits the incident; this is not proof of full business recovery. Source changes/revised frozen baselines require review.

Timezone is Asia/Dubai. Exclude the current day and observations made before that day's Dubai midnight. A source can lag yesterday by one reporting day, explicitly labelled; older or >48-hour-old observations are unknown. First detection needs seven complete dated baseline observations. New branches and low-volume branches are not emergencies without that evidence. Saved historical incidents may be retained when current evidence becomes unavailable.

## Alert rules (owner decision 2026-12-27)

Detection is unchanged. These rules decide what is announced and where (`src/services/order-alert-policy.ts`).

- **Valid day:** complete, whole number, saved once, observed after the Dubai day ended, and not pending. A missing, partial, unconfirmed or pending day is neither zero, nor recovery, nor part of an average.
- **Pending zero (Keeta):** a zero read from a store order card (`STORE_ORDER_CARD`), or any zero read before 07:00 Dubai the next day. Only alerts use this flag. Daily Orders PDF, Performance, Growth and Lens are unaffected.
- **Volume:** mean of the valid days among the 28 days before the drop, at least 14 valid. The day itself never counts. Below 10 is low volume. With fewer than 14 the volume is unknown, and the branch keeps its own message, which says so.
- **Own message:** a drop at a branch with a mean of 10 or more, or unknown volume, and its recovery.
- **Daily digest:** drops and recoveries of low-volume branches, at the first check from 10:30 Dubai. At most one a day, and only when it holds a drop. Recoveries alone wait. Evidence that arrives after 10:30 is in the next day's digest.
- **Two zeros:** two consecutive calendar days of confirmed zero, at a low-volume branch with orders on at least 90% of its valid days, get an own message once per run of zeros.
- **Recovery (rule A):** the first valid day at 50% or more of the frozen baseline. The dashboard says a branch is above the emergency threshold as soon as it is; the recovery message waits for 50%.
- **Repeated drop:** the frozen baseline is kept seven calendar days after the recovery. A fall to 20% of it in that time is announced once as a repeated drop, on the same channel.
- **Already over:** an outage (or two zeros) that had ended when first observed is only listed in the digest. This includes a branch switched on again.
- **First scan of a source (after release, new, or late), or a changed source:** history is recorded and nothing finished is announced. An incident announced by the earlier rules is not repeated.
- **Corrections:** a revised baseline is recalculated only when all seven reference days are valid; up to five earlier totals are kept. If the announced drop no longer holds, one correction is sent, not a recovery. A late day directly before the last processed day is replayed; an older late day only enters the averages.
- **Duplicates and retry:** event IDs come from source, branch, start date and type; the digest ID from its Dubai date. A scan whose state was not saved is repeated with the same IDs. If that day's digest was already queued, items it did not hold wait for the next one. A failed send stays `UNKNOWN` and is never repeated.

State is saved in `orderEmergencies.alerts` and `.digest` of the watchdog JSON; no table or schedule changes. Earlier code ignores these fields. **Rollback guard:** after the real messages are queued, each open drop these rules already dealt with is recorded in the outbox under the identity the earlier code would use, as `SENT` with the body `ROLLBACK_GUARD`, so a rollback does not announce it again. A real message with the same identity replaces the marker. Drops not told yet (waiting for the digest, or only counted by a full digest) and recoveries are never marked. After a rollback the earlier rules still apply: they can send their own recovery messages and announce drops that open afterwards.

## Sources and scope

`order-emergency-reader.ts` reads saved daily counts from published Talabat revisions, Keeta exact-day period snapshots (per account), Noon finalized exact-day store reports, and Deliveroo 30-day `total_orders` dated series. No portal calls, collection, backfill, schedules or credentials change. Talabat reuses published field revision rules and the existing narrowly approved zero-order evidence helper; blank values are otherwise unknown. Source/account lineage and revisions remain internal. Deliveroo's total-order definition remains platform-specific; no cross-platform order sum is produced.

The server requires `overview.emergencies`, Overview, and the respective Performance/Operations grant, then filters by **current active source registry and current brand/branch scope**. A branch scope matches the saved branch ID (what the user form stores) or its canonical key; the data coverage audit uses the same check. New explicit custom accounts must be granted the new feature; legacy full-access/owner policy remains unchanged. Display names never authorize a join. `GET /api/dashboard/performance/latest?dataset=order-emergencies` projects permitted evidence only; internal incident dictionaries, revisions and global source errors are not returned.

## Execution and delivery

Disabled by default. Set `ORDER_EMERGENCY_ALERTS_ENABLED=1` in the existing cloud deployment to enable the existing authenticated watchdog's extra step. The watchdog's schedule remains 15 minutes; daily evidence scans run at most hourly after a successful scan. Dashboard requests only read the saved snapshot. Failed scans retain prior incidents; the dashboard marks a failed or >2-hour-old monitor as unknown rather than claiming current emergencies or normality.

The watchdog JSON gains optional `orderEmergencies`, `emergencyPending`, `emergencyError`; old payloads remain valid. A separate `dashboard_order_emergency_notifications` outbox uses stable SHA-256 identifiers per source/branch/incident start/event type. Queue insertion and claim are autocommitted before sending, outside the watchdog's transaction. Replays and snapshot-save rollback therefore do not resend an already claimed event. One delivery, at most 12 events and 3,800 characters (the daily digest alone may reach 3,600), is attempted per watchdog check to bound latency. Backlog drains on later scheduled checks without rescanning daily history. Messages use existing server-side Telegram configuration; there is no new recipient.

**Evidence read failures:** the monitor records, per platform, `attemptedAt`, `lastSuccessAt`, attempts, duration, a sanitized classification of the first failure (`QUERY_TIMEOUT`, `QUERY_CANCELLED`, `CONNECTION_FAILED`, `SQL_FAILED` with SQLSTATE, `RESULT_TOO_LARGE`, `BUDGET_EXHAUSTED`, `UNKNOWN`) and the retry outcome separately (`RECOVERED`, `FAILED`, `NOT_STARTED`). The Talabat history read runs under a server-side `statement_timeout` of at most 8 seconds (client backstop 1 second later), computed after its connection is ready from the 28-second invocation budget less an 11-second reserve. With under 4 seconds available the statement is not sent and the platform is reported `BUDGET_EXHAUSTED`. Other platforms and Daily Orders keep the 5-second client timeout. The monitor runs at most two evidence reads at once (the pool has three connections and the watchdog holds one), queuing the rest itself. At most one same-invocation retry follows, only for a server statement timeout confirmed by message as well as SQLSTATE 57014 (other cancellations are not retried) or a failure before the statement was sent, only when no other read may still be running, and only within the budget. A failed platform appears in `emergencyDegraded` (watchdog) and `degraded` (dashboard) while `emergencyError` stays false, so other platforms remain current. Incidents, baselines and notification identity are unchanged.

**Delivery ambiguity:** Telegram cannot provide exactly-once delivery across a process crash. A timed-out/failed request is recorded UNKNOWN and is not automatically retried; a crash after claiming may leave CLAIMED. These states produce an owner-only Telegram review notice on the next delivery check. Inspect outbox state before any deliberate resend. This favors avoiding duplicate notifications; dashboard detection persists even if a health Telegram message fails. A detected incident is not proof that menu problems caused the decline. No real Telegram test messages belong in validation.

## Investigation evidence (next checks)

For each confirmed emergency, an optional version-1 `diagnosis` enriches the saved row. It compares the incident report day with **daily means or ratios of summed denominators across the frozen seven-day baseline**, never with a different week. Published source revisions/account lineage must match the initial order read. No additional portal collection, schedule, notification recipient or business-policy threshold changes. Existing Telegram event identities stay unchanged; enriching an old incident does not resend it.

Only emergency sources are enriched. Context reads are bounded (3-second query timeout, 18,000-row limit) and failures leave the order emergency intact with insufficient context. Talabat uses published field projection; Keeta uses exact shop conversion/opening cards (hours converted to minutes); Noon uses exact-day funnel and operating hours; Deliveroo uses dated rejected-order series, not 30-day service totals. Nulls, missing days, duplicate shop metrics and invalid denominators remain unavailable. Each measurement requires the current day and all seven baseline days; there is no partial mean.

Investigation screening, not a vendor SLA or causal model:

- Visits decline at least 30%, with baseline mean at least 20; exposure decline at least 30%, with baseline at least 50.
- Reported ordering/visit ratio declines at least 30%, with baseline and current visits at least 20. This is a ratio of reported stages, not a traced customer cohort. If visits also fell, the wording explicitly says so.
- Unavailable share of scheduled time reaches at least 10%, rises at least 5 percentage points, and at least 20 unavailable minutes are observed. Baseline availability uses summed minutes, not mean percentages.
- Cancelled/lost share of reported successful-plus-cancelled/lost orders reaches at least 10%, increases at least 5 points and includes at least 2 affected current orders. Deliveroo rejection counts are kept distinct: at least 2 observed rejections and an increase of at least 2 against the daily baseline; no invented denominator.

Ranking prioritizes availability, then cancellation/rejection, then the larger relative funnel decline. The ranking is a review heuristic, not an estimate of sales explained. One leading check appears inline, up to two additional signals and the matched measurements stay under the existing disclosure. No strong signal and missing evidence are distinct states; neither establishes a cause. The server returns bounded derived fields only after existing section/platform/active-branch scope checks; stale or unknown emergencies carry no diagnosis. Old saved snapshots remain readable while awaiting the next hourly scan.

After this release, an existing emergency without a diagnosis receives one upgrade at the next watchdog check; a persisted insufficient-context diagnosis does not trigger repeated sub-hour scans. Ordinary hourly cadence resumes thereafter. A negative screening result requires at least one actual screen to be evaluable; unrelated cart-only measurements cannot imply that meaningful checks were completed.

## Daily Decisions in Overview

The existing collapsed emergency panel opens to a short queue drawn from the same scoped, saved snapshot. Detected groups appear once in the queue before individual incidents. Individual incidents are ordered by confirmed consecutive days, then by the order shortfall against their own baseline. The queue shows up to three entries and reserves one slot for coverage when authorized sources lack evidence. Each entry opens its evidence in the same panel. The full incident list and its filters remain available below.

Coverage counts assessed, insufficient or unknown, and below-volume sources separately. An empty authorized snapshot calls for a coverage review. Sources with confirmed evidence above the emergency threshold appear in a separate disclosure with their current orders and frozen baseline. This view adds no source reads.

## Verification

Targeted tests cover exact threshold/volume boundaries, incomplete/duplicate/future data, frozen baselines, stale evidence, scope/grants, durable outbox deduplication and ambiguous delivery, and hourly throttling inside the existing watchdog. Browser preview uses clearly synthetic data, never production evidence. Read-only production source dry-run on Nov 19 confirmed all four SQL readers work; one bounded four-source scan took about 5.3 seconds (network/cold-start dependent), not a measurement of monthly compute savings.

Disable the environment flag to stop new scans and delivery without altering collector schedules or removing saved data. The public feature can also be independently withdrawn from a custom user. Release verification and any remaining limits must be recorded before enabling production.

## Released and activated

- Runtime release `9706ef6` is deployed to production; GitHub verification and Vercel deployment succeeded. Build and all **350 tests** passed. Standards/spec reviews were completed; disclosure persistence and initial UNKNOWN health-notification retry findings were resolved with regression checks.
- Synthetic browser checks covered 1440/390px, light/dark, LTR/RTL, local overflow (none), brand filtering, keyboard disclosure, preserved disclosure, pending/empty/error/retry and late responses after auth reset. These are synthetic UI checks, not an authenticated production UI inspection. The production module is reachable; an unauthenticated emergency API request returned 401.
- The Production-only config `ORDER_EMERGENCY_ALERTS_ENABLED=1` was saved before release. Existing cron job 8638496 remains enabled every 15 minutes in Asia/Tehran. No collector schedule or credential changed.
- First execution was manually started through that existing cron job on **2026-11-18 23:10:53 UTC (Nov 19, 03:10:53 Dubai)**, against genuine saved data. HTTP 200 in **8.74 seconds**; scan error false; 124 registered source/branch entries saved. Two real emergency events reached outbox SENT after Telegram acknowledgement; delivery uncertainty false. No synthetic alert was sent to production.
- Delivery acknowledgement confirms Telegram accepted the messages, not that a person read them. Fresh-report completeness and real-world menu root causes remain unverified where evidence is absent. Automatic calendar execution after activation is checked separately from this manual initial run.

### Next-checks release verification — November 19

- Runtime `2c28944` deployed successfully; GitHub verification, build and **361 tests** passed. New PGlite fixtures execute all four context SQL paths, including alias projection and hour/minute conversion. Both review axes closed the priority and incomplete-screening findings.
- Synthetic browser verification passed at 1440/390px, light/dark, LTR/RTL: no horizontal overflow or page errors, filters and keyboard details worked, disclosures persisted, and pending/empty/error/retry/auth-reset race checks passed. Authenticated production UI was not inspected.
- An execution through the existing watchdog at **07:42:07 UTC / 11:12:07 Tehran** returned HTTP 200 in **8.7 seconds** and saved diagnoses. Production read-back confirmed matched evidence for Kabab Al Sham — Al Twar (visits) and FRB Shawarma — Qusais Kitchen (ordering/visit ratio); each retained seven displayed measurements. Their report date remains explicitly Nov 17, not today. No menu root cause was established.
- Existing Telegram outbox remained at two SENT events after enrichment: no old incident was resent. Source collection schedules, recipients and refresh policy are unchanged.
- Bounded read-only dry runs also observed occasional Talabat history timeouts; those remain source-specific unknown evidence, not fabricated zero trading or explanations. Context enrichment errors are isolated from detection. Neither the 8.7-second run nor local query timings establish monthly Neon cost/savings.

Noon and Keeta share the Daily Orders readiness checks (see DAILY-ORDERS.md). An invalid current day yields UNKNOWN. An incomplete seven-day window prevents a new alert. A missing or invalid baseline day within the requested window yields UNKNOWN (BASELINE_UNVERIFIED). Older days age out without blocking recovery. The frozen total remains unchanged. Uncorroborated zeros yield ALL_ZERO_UNCONFIRMED. Early Noon observations retain their report date to avoid falling back to an older day. No automatic recovery on missing evidence.

## Deliveroo emergency guard (temporary, `DELIVEROO_EMERGENCY_ENABLED`)

Deliveroo daily order points have no verified readiness rule yet (a point can be a provisional zero, and saved history can be replayed after a collection gap). Until one is approved, Deliveroo emergencies are guarded:

- **Default off.** Only the exact value `true` turns Deliveroo emergencies on; unset, empty, `1`, `TRUE` or anything else keeps them off. The check is default-deny inside `evaluateEmergencySnapshot`, so a caller that omits the option is guarded too.
- **While off**, Deliveroo rows are `UNKNOWN` with reason `DELIVEROO_EMERGENCY_DISABLED`. No incident is opened, updated or resolved, nothing is queued, and no Telegram message mentions Deliveroo. Evidence is still read and the daily audit still shows the dated points; a missing day never becomes zero.
- **Open incidents are preserved unchanged** (incident and row, even if later evidence recovers or disappears) and are never closed by the guard.
- **Replay protection when turned on.** The first scan after the guard was off, or never on, may rebuild an incident from saved history. Such an incident is shown (`EMERGENCY`) but marked `silent`: no OPEN and no EXIT message. Incidents that begin after that scan, and incidents already announced before the pause, notify normally. Snapshots without the `deliverooGuard` field (written before this change) never announce Deliveroo.
- Only Deliveroo is affected. Talabat, Keeta, Noon, Deliveroo ratings, Core delivery, Branch Lens, historical Operations and `DELIVEROO_RATINGS_ENABLED` are untouched.
- **Not implemented, on purpose:** a fixed readiness hour, mandatory 24-hour double confirmation, positive-history-based zero confirmation. Pending Telegram events queued before this change are not removed by the guard; check the outbox before first deployment.

Keeta order card: a 0 from a blank, failed or unreadable card is missing evidence, not a zero day. It neither opens nor resolves an incident, and an incomplete seven-day window prevents a new alert.
