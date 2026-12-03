# Keeta Performance: account coverage and scope

Baseline: `main` at `284c52b9f7e05920285ff75beab6faa3bf9d5c0d`. The deployed SHA was not verified.
The active account scope is owned by the collector. RCC keeps no list of expected accounts; a
non-secret transfer contract is to be designed separately.

## Response contract (`/api/dashboard/performance/latest?dataset=keeta`)

Visible branches exist:

```json
{"state":"SUCCESS","snapshot":{"shops":[],"observedAt":"","coverage":{},
 "accountCoverage":{"completeness":"UNKNOWN","included":[],"missing":[]}}}
```

- `completeness` is always `UNKNOWN`. There is no `COMPLETE` value.
- `included`: accounts in this report with at least one branch visible to the user.
- `missing`: accounts known to have a report only for another period, that the user may see.
  An empty list does **not** mean nothing is missing.
- `observedAt` and `coverage` never include an account with no visible branch.

## Narrowed view (some branches of the report are not visible)

Applies to the performance endpoint, to `GET ?dataset=keeta` without a period selector and to the Keeta
input of Growth and Lens. The last three read the ratings API (`talabat-rating-monitor-vercel-poc`).

- The response holds only `ok`, `platform`, `state` and listed snapshot fields: version, platform and
  period fields, `observedAt`, `shops`, `customers`, `items`, `itemsByShop`, `coverage`,
  `brandScopeAvailable`, `accountReports` (whole visible accounts only) and `accountCoverage`.
- Origin is proven by `accountReports` covering every visible branch, or by a single-account
  `accountCoverage.included`. Otherwise `observedAt` is `null` and no account is named.
- Account `coverage` flags and counts are returned only when every account holding a visible branch is
  visible in full. Otherwise:

```json
{"coverage":{"scope":"VISIBLE_BRANCHES","branches":1,"opening":1,"ready":1,"itemStores":1}}
```

  - `opening`, `ready`: visible branches with at least one such metric; present only when every visible
    branch carries the field.
  - `itemStores`: visible branches whose single item record is complete; absent without `itemsByShop`.
  - The denominator is `branches`. `business`, `service`, `customers`, `items`, `orderCounts` and
    `frequencyContextVerified` are unavailable and must not be read as false or zero.
- Consumers: the Keeta page judges customer data per visible branch; Growth marks a row with unknown
  save time `COLLECTION_TIME_UNAVAILABLE` and excludes it from comparison and ranking.

No visible branch: `{"ok":true,"platform":"keeta","state":"EMPTY","snapshot":null}`, the existing
"no saved report" shape. It carries no period, save time or account. The exact-period endpoint adds
`request`, `canRequest` and `dispatchConfigured` as before.

Read failures (either snapshot table, branch registry, request status) remain HTTP 502.

Authorization for a missing account: administrators and portfolio managers see it unless all its
registered branches are inactive; other users only when one of its branches is already registered,
active and within their brand or branch scope. This lookup is read-only.

## Existing dependency, not changed

A GET still registers unknown branches of the included report (`registerBranchSources`), and branch
authorization depends on that registry, with the brand derived from the shop name.

## Release order

Have both packages (RCC and `talabat-rating-monitor-vercel-poc`) committed, reviewed and ready before
either release starts. The deployed versions of both were not verified.

1. **RCC first.**
2. **Producer immediately after.**

Between the two releases, when only one account is saved, restricted users temporarily lose the Keeta
Growth comparison: rows show `COLLECTION_TIME_UNAVAILABLE`, and `GET ?dataset=keeta` returns
`observedAt: null` to them. With two or more saved accounts the producer already sends account origin.
RCC caches the producer response for up to five minutes, so recovery can lag by that long.

Do not release the producer first: RCC at `284c52b` passes `accountCoverage` through, so it would give
the account name to a user who sees none of that account's branches.

## Remaining limits

- An account that has never been saved is invisible: not named and not counted.
- Exact periods read only rows for that period, so `missing` is empty there even for an account with
  other history. It can be filled only in the latest weekly view.
- The latest view picks the newest week across all accounts before scoping. A user whose account is
  only on an older week gets `EMPTY`, without a hint that an older report exists.
- Manual request status is per period, not per account, and is returned as before.
- Producer dependency: at `d7d1781` the ratings API sends no account origin when only one account is
  saved, so restricted users lose those comparisons. It needs
  `accountCoverage:{included:[accountKey],missing:[]}` on that path (see Release order).
- The producer sends no shop ids for accounts on another period, so `missing` is always empty for its data.
- A snapshot with no account origin gives a restricted user no save time.
- Shop rows are returned as saved. They are keyed by shop, but their source fields were not audited
  one by one.
- Data audit, order emergencies, Lens trends and rating history read their own sources and are not
  covered by this change.
