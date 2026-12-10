# Keeta dataset coverage (stage 1) — RCC

`performance-proxy.ts` drops invalid `datasetCoverage`; `keeta-snapshot-scope.ts` replaces it with
`coverageView` (visible branches only, states without reasons, brand only under the existing brand
access rule); `public/keeta-performance.js` names the actual brand state. Old or invalid metadata
shows the existing text.

## Release order and rollback

1. Talabat read API (validated merge of `datasetCoverage`).
2. RCC (proxy validation, scope projection `coverageView`, UI).
3. Keeta collector (writes `datasetCoverage` v1).

Both consumers must be released before the collector.

**Stored data outlives the collector.** Stopping or reverting the collector does not remove
`datasetCoverage` from snapshots it already saved. From the first saved report that contains the
field, the RCC and Talabat protections (strict validation, no raw field or reasons in responses,
explicit per-account merge, branch scope) must stay in place through every rollback. A plain revert
of RCC or Talabat to a version without them is not safe: the earlier merge and full-view scope pass
the raw field through and attribute the first account's brand state to the whole merge.

- Collector: may be fully reverted; newer reports then read as `UNKNOWN`.
- RCC / Talabat: only the UI or presentation may be rolled back. A full consumer rollback needs
  read-only proof that no readable snapshot still carries the field; removing stored data needs its
  own authorization.

Contract (`version: 1`): per-shop and brand states for items, pay, frequency and conversion —
`AVAILABLE`, `EMPTY`, `INCOMPLETE`, `SOURCE_REJECTED`, `RESPONSE_INVALID`, `PORTAL_NOT_READY`,
`FAILED`, `NOT_REQUESTED`; readers add `UNKNOWN` for absent, old or invalid metadata. Existing
`performanceCoverage`, `state`, `missing`, health, watchdog, Telegram, requests and KPI definitions
are unchanged.

The three-repository contract test lives in RCC: `tests/keeta-dataset-coverage.integration.ts`,
run with `npm run test:keeta-coverage-contract` and `KEETA_COLLECTOR_REPO`, `TALABAT_READ_API_REPO`
(optional `KEETA_COLLECTOR_BASELINE_REPO`). It uses synthetic data, disposable PGlite and a mocked
fetch only.
