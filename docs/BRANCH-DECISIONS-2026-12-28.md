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

## Keeping history while ending current operations: proposal, not implemented

Deactivating a record on the Branches page hides its saved history, so **no deactivation is approved**. Until the change below
is approved, closed and never-live branches stay in every active view.

**Lowest-cost option: a small list in code, per source, no migration.** For each entry: platform, source ID, `CLOSED`,
`NEVER_LIVE` or `MOVED`, and the date the owner reported it (never presented as the closure date; `MOVED` keeps its real
2026-11-01 date). `active` keeps its meaning (access and visibility).

| Surface | Listed source |
|---|---|
| Order emergencies and Telegram, data audit, Daily Orders PDF, Overview counts and priorities, Lens early warning | Left out |
| Ratings history, Performance periods, Reviews, Lens past periods | Unchanged, labelled with the status |
| Access grants, registry, stored data, alert state, Core | Unchanged |

First entries: Talabat 781834, Keeta 1644314388, Deliveroo 778123 (Kabab Al Sham Aweer); Talabat 795639 (Al Leekh Aweer);
Keeta 1644330728 (FRB Shawarma Al Wasl); Talabat 797212 (`MOVED`). It is per source, so the live Fujairah Keeta store is
not touched. Reopening means removing the entry in a reviewed change.

To decide before building: whether Core should also see these as inactive, and whether the owner later wants to edit the
status on screen (that needs a column on `dashboard_branch_sources`, hence a migration). Collector rating alerts do not read
RCC and are outside this proposal.

## Registry changes needing a migration: plan only, not executed

1. Store 1103122: rating is on `cca5`, performance on `4df5`. Move both to one record.
2. Optionally consolidate the split pairs. Every user scope on either record must be decided first.
3. `dbb3` (`Other - KS - Twar`) has no source; Kabab Al Sham Keeta Twar already sits on `5456`. Check user scopes first.
4. `7099` (`Other - Aweer`): wait for a confirmed source ID.
