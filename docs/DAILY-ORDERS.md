# Daily orders

Administrators with all four performance permissions open **Daily orders** from the account menu. The same table is sent as a PDF to the existing Telegram alerts chat. No collection is requested; only saved data is read. No platform totals are calculated.

## Sources

Counts come from `readEmergencySeries` limited to one day, so completeness rules match the order emergency monitor (`docs/ORDER-EMERGENCIES.md`):

| Column | Saved evidence | Count |
| --- | --- | --- |
| Talabat | published daily report revisions | Successful Orders, including the approved zero-order evidence |
| Keeta | exact one-day period snapshot with business coverage | shop_valid_order_num |
| Noon | exact one-day snapshot observed from 09:30 Dubai the next day | store ordersCount |
| Deliveroo | 30-day Operations snapshot ending on the report day | total_orders (includes rejected orders, as the monitor does) |
| Careem, Smiles | no order source connected | — |

`—` means unavailable, `0` a confirmed zero.

Keeta and Noon save all-zero results before the portal has processed a day (observed December 2026: every store zero and no sales, later replaced by real counts; Noon values observed before the roughly 09:00 refresh were 0 or a small fraction). Daily Orders and emergency monitoring accept a zero only alongside a valid positive order count for the same platform, account, day and revision. Fully idle accounts remain unavailable. Noon observations before 09:30 Dubai the following day are excluded. An external scheduler for collecting Noon after that time is described in `docs/NOON-DAILY-ORDERS-SCHEDULER.md`; it is disabled unless configured. This heuristic cannot detect every partial positive result.

 A platform whose read failed is named under the table.

## Rows

Branch and brand names use the approved display names in `public/branch-labels.js`. Records with the same display name share a row unless one platform has two stores there. Active branches without any order source are omitted.

## Expected availability at delivery time

The report is built at delivery time and depends on when each collector actually ran. Deliveroo Operations normally saves the previous day after 10:00 Dubai, so its column is usually `—`. Noon is usually `—` at 10:00: its performance run is scheduled for 12:37 Dubai and delayed runs land before the 09:00 refresh. Keeta is `—` when its only run happened shortly after midnight. Talabat is normally ready. The dashboard view shows values that arrive later in the day.

## Delivery

Vercel cron `0 6 * * *` calls `/api/cron/daily-orders` (10:00 Dubai). On the Hobby plan it can fire at any time within that hour, is not retried, and can occasionally be delivered twice. Cron jobs run only on Production.

A report date is claimed once, before transmission, in `dashboard_daily_order_delivery` (`docs/daily-orders.sql`). A null `sent_at` means unconfirmed: check Telegram and the deployment log before any manual recovery. There is no automatic retry after a claim.

Requires `CRON_SECRET` (at least 32 characters), `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` and the database table.

Each brand starts a new PDF page and repeats its heading every 34 branches.

Deliveroo values are provisional: they are saved observations with no verified readiness rule yet. They are still shown (a reported `0` stays `0`; a missing, duplicate or incomplete day stays `—`), marked with `*` in the dialog and PDF, and the PDF/dialog explain the mark. This labelling does not depend on `DELIVEROO_EMERGENCY_ENABLED`. API rows carry `provisional: boolean[]` aligned with `counts`.

## Provisional values

`src/services/provisional-orders.ts` labels a saved order value as not final: Keeta when it was observed before 07:00 Dubai on the day after the report date (or the observation time is unknown), and every Deliveroo value until a finality rule is verified. The label follows the observation time only; an early value does not become final as days pass.

- Daily Orders and the PDF keep the value and add `*` to that cell. Unknown, blank-card and unconfirmed all-zero values stay `—`.
- Data Audit lists provisional days apart from complete and missing days; a weekly total that contains one is not reconciled (`DAILY_PERIOD_PROVISIONAL`). Snapshots saved before the label show it after the next monitor scan.
- Deliveroo Operations marks order counts. Keeta Growth names rows whose report period was read early.
- Alerts, baselines, Growth figures, eligibility and ranking do not read the label. Keeta Lens and weekly history are not labelled.
