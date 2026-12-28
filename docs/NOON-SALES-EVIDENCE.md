# Noon orders and revenue for completed periods

A Noon report saved before Noon finished processing its last day shows low or zero values. RCC reads
such periods from other saved reports. Nothing is written and no saved report changes.

Code: `src/services/noon-sales-rules.ts` (rules), `noon-sales-selection.ts` (SELECT only),
`noon-sales-report.ts` (report shape).

## Which value is shown

A period that includes today (Dubai) is unchanged. For a completed period:

1. The newest saved report, if it is valid for both orders and revenue: observed at or after 09:30 Dubai
   on the day after its last day, exact 24 scopes, no contradiction between orders and revenue.
2. Otherwise, for each metric: the newest valid report for exactly that period, else every date once. A
   date comes from its valid daily report, else from the chart points of the two newest eligible monthly
   reports (day 1 of the month, not seven days long). A seven-day report's chart is never a value source.
3. Otherwise unavailable, never zero.

For one date and metric all 22 outlets share one source. Revenue 0 is accepted only beside 0 orders.
A day on which every outlet is 0 is unconfirmed. Disagreeing sources give unavailable.

The search for a valid report has no fixed revision limit; it stops after 24 invalid rows
(`SEARCH_LIMIT_REACHED`).

## What a consumer sees

- One older report valid for both metrics is shown whole.
- Otherwise the snapshot has `evidence.composed`: only orders, revenue and average order value. Meal
  times, items, customer and operational figures are unavailable, not copied from the incomplete report.
- The comparison period follows the same rules, also beside a saved report. Where its sales differ from that
  report's own previous figures, every `*Previous` field is dropped and only the resolved sales are compared.
- A period with no saved report of its own stays `EMPTY`, so it can still be requested.
- `evidence` names each metric's source, snapshot ids and observation time. A user with a partial branch
  scope gets `NOT_CONFIRMED` instead of the reason, which would describe other outlets.
- Performance, Growth and Lens use these rules. Order alerts, the daily-orders PDF, the collection
  request status and the scheduler do not; they are unchanged.

## Known limits

- 09:30 is RCC's provisional cutoff, not a guarantee from Noon.
- Yesterday stays unavailable until a collection observed after 09:30 is saved. After an early-morning run the
  latest week can show no orders or revenue in Performance, Growth and Lens until the next run.
- Growth needs both metrics for a comparison, so one unavailable metric leaves that branch unranked.
