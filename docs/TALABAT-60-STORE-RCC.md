# RCC support for the Talabat 60-store account

Prepared 2026-12-26 on `c167196`. Tested with synthetic data only: nothing here was run against Production, and no registry record was read.
Collector side: `docs/ACCOUNT-SWITCH-V2.md` in the Talabat repository.

## Behavior

- `Kabab Mahaleey` (also `Kabab Mahaleey Restaurant`) is its own brand, last in the brand cards and Branch Lens, with initials
  until a logo is supplied. The Daily Orders PDF and plain selectors stay alphabetical, as before.
- Talabat 1125665 (`Kabab Al Sham, Industrial Area`) and 1125666 (`FRB Shawarma, Al Taween`) display as Fujairah. The rule in
  `public/branch-labels.js` matches platform `talabat` and the exact store ID. There is no name fallback, because every view that
  shows these stores has the source ID. A same-name store with another ID, or on another platform, keeps its own name.
- One registry record is one physical branch. An approved store names the whole Daily Orders row, so Talabat and Keeta stay on one
  row whatever name the record was saved with. Branches and Users follow the same rule. Only a second Talabat store on the same
  record keeps the saved name, on its own row, so no value is suppressed.
- Kabab Al Sham Fujairah: Talabat 1125665 and Keeta 1644310820 share one record (owner, 2026-12-23 registry audit).
- FRB Shawarma relocation (owner, 2026-12-26): Keeta 1644329430 kept its ID and moved from Aweer to Fujairah on 2026-11-01, Dubai day.
  Talabat 797212 stays the historical Aweer store; Talabat 1125666 is the Fujairah store. Nothing in the registry changes.
  - One date uses that day's location. A period with days from both shows `Aweer → Fujairah`. Growth includes its comparison period.
  - Ratings use the observation time. Rating history and Keeta Performance add a note when the view crosses the move.
  - Without a date the saved name stays; the rule never guesses.
  - Daily Orders moves only this source. Talabat 797212 or any other store on the old record stays on the Aweer row, so an empty
    Aweer row can remain while such a store is active in the registry.
  - Branches and Users show `Fujairah (formerly Aweer)` when the store is the only rated Talabat or Keeta store on its record.
    Access still follows the saved record: the Talabat and Keeta stores need separate grants while they are on separate records.
  - On screen, the relocated store has its own grouping key, so Talabat 797212 data cannot reach Fujairah.
- Canonical keys, source names, source IDs, access scopes and `branchIdentity` aliases for existing stores are unchanged.
- A user limited to selected brands sees Kabab Mahaleey only after an administrator grants it.
  A user with the whole Kabab Fareej brand sees Al Salamah A without a new grant.

## Registration of 1127440 and 688684

RCC registers an unknown source on first read, from its name, and never moves it later. With older RCC code, 688684 would be saved
permanently as brand `Other`. The release order therefore matters more than the registration itself.

| Store | Canonical key | Sources |
|---|---|---|
| 1127440 | `kabab fareej\|al salamah a` | `rating:talabat` `TB_AE;1127440`, `performance:talabat` `1127440` |
| 688684 | `kabab mahaleey\|al salamah a` | `rating:talabat` `TB_AE;688684`, `performance:talabat` `688684` |

The only write path is the collector's `scripts/register-al-salamah-branches.ts`; RCC adds no second one. It is a dry run by default,
runs in one transaction, inserts only missing rows, and also registers the stores for Reviews. Each step needs its own approval:

1. Release this RCC change and confirm the deployed commit.
2. Run `docs/sql/talabat-60-store-preflight.sql` (`BEGIN READ ONLY` … `ROLLBACK`). Continue only if result 1 shows `MISSING` or `READY`
   for both `ADD` stores and result 2 has no `REGISTERED_AS_OTHER`, `EXPECTED_KEY_INACTIVE` or `REVIEW_NAME` row.
3. Dry run. `BRANCH_REGISTRY_CONFLICT` or `SOURCE_REGISTRY_CONFLICT` means stop. Its success output does not list what is missing;
   the preflight does.
4. Apply once, then repeat the preflight: four `ADD` rows `READY`, two `EXPECTED_KEY` rows with two sources each.
5. Repeating the apply step changes nothing.

If a store is already under `Other`, do not rename or delete anything: sources, history and user scopes may point at that record.
Prepare a separate, reviewed correction. New empty registrations need no rollback; the owner can set a branch inactive in Branches.

## Closed stores 790596 (Al Dafrah) and 790760 (Al Jimi)

- Registry status: both already inactive, per the owner from the 2026-12-23 database review. Not re-read here; preflight result 1
  should show `INACTIVE` for their registered sources. Do not reactivate them. No deactivation step is needed.
- An inactive branch is left out of Ratings, Performance, Lens, Reviews, Daily Orders and alerts. Its history stays saved.
- `active` belongs to the branch, not to a source, so any other platform attached to the same record is hidden too. Preflight
  result 3 shows whether one is. In code, RCC's Noon scope has no Kabab Al Sham store and Deliveroo has only Aweer.

**Rollback risk.** Portal access and RCC status are independent. The legacy account's scope guard expects both stores in the portal,
even though they are inactive in RCC. If Talabat removes them from that login, a legacy run can fail its scope check and rollback
would stop working. The guards were not changed. Keep both stores accessible in the legacy account until the rollback period ends.

## Checks

`tests/talabat-60-store.test.ts` covers identity, order, exact-ID display names (same-name stores, other platforms), the dated relocation, shared Daily Orders rows, access, Reviews, PDF, alerts and the preflight SQL.
