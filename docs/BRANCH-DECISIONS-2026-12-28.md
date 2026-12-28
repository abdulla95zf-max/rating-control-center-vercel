# Owner branch decisions, 2026-12-28

Registry facts below come from the saved read-only export of 2026-12-27 08:18 UTC, except Al Salamah, which changed after it.
Nothing here was run against Production.

**Al Salamah registration (evidence read from GitHub Actions, 2026-12-28).** Talabat workflow `talabat-register-al-salamah`,
run 52109421630, 2026-12-27 12:36 UTC, reported `applied: true` for 1127440 and 688684 (dry run 52109006813 four minutes
earlier). Performance run 52232049190 on 2026-12-28 saved a verified 60-store scope, which includes both. Their per-store
values and registry rows were not re-read here. Do not register them again.

## What the code does

`public/branch-labels.js` maps exact platform + source store ID to one approved physical branch. It changes display names and
grouping only. Registry records, canonical keys, source IDs, access grants, alert keys, incident state and the Core payload
are unchanged.

- Screens and Lens still join any matching display name, after access filtering (unchanged). On the 27 Dec registry
  export every same-name pair they join is owner-approved, so this has no effect today; a future unapproved pair would join.
- The Daily Orders PDF now merges two records only for one approved branch, never for a matching name alone.
- Order-emergency and data-audit names (including Telegram) use the approved names.
- Users shows the saved record name beside a label shared by two records, e.g. `RAK (saved as RAK, Al Dhait South)`.
- A new source of an approved branch needs a new entry in the map; it is never added by name.

The owner wrote FRB Kabab Hoshi as `Hoshi / Al Noof`; the saved Talabat name of 729487 is `Al Bdai'a Suburb`. It is mapped by ID.

## Branch status, platform presence and collection

These three are independent. No sales, rating or coverage gap is treated as closure.

| Brand and branch | Real status (owner) | Note |
|---|---|---|
| Kabab Al Sham Aweer | Permanently closed in the last few days, date unknown | Record still active |
| Al Leekh Aweer | Closed together with Kabab Al Sham Aweer, date unknown | Record still active |
| FRB Shawarma Aweer | Moved to Fujairah on 2026-11-01 | Talabat 797212 is history; Keeta 1644329430 continues |
| FRB Shawarma Al Wasl | Never live on Talabat or Keeta | Keeta record still active |
| Kabab Al Sham RAK | Never live; may open later | Record inactive; reactivate on launch |
| Taazaa Mumbai Barsha, Hoshi | Not live yet; launch expected soon | Records inactive; reactivate on launch |
| Al Leekh Al Nahda 1 | Inactive for at least six months; reopening unknown | Record inactive |
| FRB Kabab Twar, Muteena | Never live | No record, none to be created |
| FRB Kabab Umm Al Daman (Dubai Land) | Open; Noon live, Talabat inactive | Noon stays in KPI and alerts |
| Al Salamah A (Kabab Fareej, Kabab Mahaleey) | Open for over a month; account access is new | Registered 2026-12-27; in the Talabat 60-store scope |

| Platform presence | RCC collection |
|---|---|
| Al Jimi and Mushrif branches of all brands: Talabat only | Collected |
| Al Leekh: Talabat only | Collected |
| Tanoorna Ghyr: Talabat and Keeta | **Keeta not collected** |
| Morwarid: Talabat and Careem | **Careem not collected** |
| Kabab Fareej Dragon Mart, Fujairah: no Deliveroo | Consistent |

Careem names Mizhar (= Muteena) and Dafza (= Twar), and Tawar1 (= Twar, probably Talabat), are documented only: RCC has no
source carrying them. Muteena and Twar are independent.

## Core location mapping (documentation only; Core and the payload are not changed)

| RCC branch | Core location |
|---|---|
| FRB Shawarma RAK; Taazaa Mumbai RAK | Taazaa Mumbai RAK |
| FRB Kabab RAK | Kabab Fareej RAK |
| FRB Shawarma Barsha / Hoshi / AbuDhabi | Barsha / Hoshi / AbuDhabi |
| FRB Kabab Ajman / Hoshi / Umm Al Daman | Ajman / Hoshi / Umm Al Daman |
| Kabab Fareej Muteena | Muteena |
| Taazaa Mumbai Nahda | Nahda |
| Kabab Mahaleey Al Salamah A | To be connected later (brand is not in the Core brand list) |

## Pending; nothing is assumed

- Core location of both Al Salamah A branches.
- FRB Shawarma Qusais in Core is probably Central Kitchen.
- FRB Kabab Ajman is probably active on Deliveroo.
- `Other - Aweer` is probably Kabab Al Sham on Keeta; not merged without a confirmed source ID.

## Current operations and history

Deactivating a record on the Branches page hides its saved history, so **no deactivation is approved**. Instead,
`public/branch-labels.js` holds an owner-reported list per platform and source ID. `active` keeps its meaning.

| Source | Status |
|---|---|
| Talabat 781834, Keeta 1644314388, Deliveroo 778123 (Kabab Al Sham Aweer) | `CLOSED` |
| Talabat 795639 (Al Leekh Aweer) | `CLOSED` |
| Keeta 1644330728 (FRB Shawarma Al Wasl) | `NEVER_LIVE` |
| Talabat 797212 (FRB Shawarma, moved to Fujairah) | `MOVED`, real date 2026-11-01 |

`reportedAt` is the day the owner reported it, never a closure date. A status belongs to a source; a branch leaves current
views only when all its sources are listed. A source which is not listed is active: Noon FRB Kabab Umm Al Daman, Keeta
1644329430 (Fujairah) and `Other - Aweer` are not listed. To bring a source back, add `activeFrom` to its entry.

| Surface | Listed source |
|---|---|
| Order emergencies, Telegram, data audit, Daily Orders PDF | Left out |
| Overview and platform rating counts, cards, Recent Changes, priorities, rating exports | Left out |
| Overview and Growth sales priorities, Growth totals; Lens early warning, priority and peers | Left out |
| Ratings table, Growth page | Listed under "Not operating · history only", labelled |
| Lens branch report | Shown, labelled |
| Talabat and Keeta Performance, Deliveroo Operations | Kept and labelled with the status today; see below |
| Rating history, Reviews, Lens coverage | Unchanged |
| Access grants, registry, stored data, saved alert state, Core | Unchanged |

Limits:

- A period page labels the status today, never the status on the report dates. A closure date is shown only when known.
- Sales, orders and cancelled-order totals cover every store in the report, with the figure for stores operating now
  beside them. Complaints (Talabat), service counts (Deliveroo), action queues, operational coverage, rankings and branch
  comparisons use operating stores only. A directly selected closed store still shows its own history.
- Funnel stage totals and brand-wide Keeta customer and item values are source figures and may include a closed store.
- Noon Performance is unchanged: no Noon source is listed. Listing one would not change that page without code.
- Records already inactive (Talabat 765997 at Umm Al Daman, Al Leekh Al Nahda 1) need no entry: current views require
  an active record, so their saved history is not shown either.
- A listed source's open incident leaves the monitor snapshot at the next scan, as with deactivation; its alert state stays.
- A new source of a closed branch is active until it is added to the list.
- Inactive records (Kabab Al Sham RAK, Taazaa Mumbai Barsha and Hoshi) are not listed; reactivate them on the Branches page.
- Collector rating alerts do not read RCC.

## Registry changes needing a migration: plan only, not executed

1. Store 1103122: rating is on `cca5`, performance on `4df5`. Move both to one record.
2. Optionally consolidate the split pairs. Every user scope on either record must be decided first.
3. `dbb3` (`Other - KS - Twar`) has no source; Kabab Al Sham Keeta Twar already sits on `5456`. Check user scopes first.
4. `7099` (`Other - Aweer`): wait for a confirmed source ID.
