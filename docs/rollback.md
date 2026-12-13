# Mating check: mares from My horses

`FEATURE_MATING_MARE_INVENTORY` is on only when it is `on`. Leave it unset, or set it to anything else, and restart the API. `GET /api/my-horses/mares` then answers 404, and `GET /api/features` reports `matingMareInventory: false`. The mating check goes back to typing a mare in (and saved My mares). No tables or columns were added.

The list returns each horse id once. A mare who is both owned and co-owned is not repeated. That dedupe has no migration. Revert the mares-list squash on `main` and deploy to put the repeated row back.

# Pulling a care-network feature back

Each feature has its own switch. It is on only when the value is `on` (spaces and letter case ignored). Unset, empty, `true`, `1`, and anything else is off. Restart the API after a change. That feature's routes answer 404, and its fields are left out of horse and barn responses. The other features keep working only while their own variables stay `on`. Nothing is deleted.

`GET /api/features` returns each switch so the website can hide the matching screens. The mating-check inventory switch is listed at the top of this file.

| Feature | Env var | What switches off |
|---|---|---|
| Ownership states | `FEATURE_OWNERSHIP_STATES` | Claims, staff claim decisions, staff breed changes, registry ingest, and the horse fields `registryDocumented`, `owned`, `disclaimer`, and barn `ownerClaim` |
| Transfers | `FEATURE_TRANSFERS` | Reading, starting, confirming, disputing, and settling a transfer, and the staff transfer queue |
| Breed confirmation | `FEATURE_BREED_CONFIRMATION` | Certificate upload, the registry inbox address, inbound registry mail, and the fields `breedConfirmed`, `breedConfirmationNeeded`, `breedConfirmStatus`, and `breedConfirmReason` |
| Registry memberships | `FEATURE_REGISTRY_MEMBERSHIPS` | Saved memberships, member vs non-member filing fees, renewal cost, and the expiry bell |
| Registry filings | `FEATURE_REGISTRY_FILINGS` | The form list (Quarter Horse or Thoroughbred name, document title, confirmed fee or null, AQHA rush when published), drafts, uploads, and marking a form submitted or confirmed |
| Registry document center | `FEATURE_REGISTRY_DOCUMENT_CENTER` | The breed-scoped document catalog, PDF prefill, filing status, and the private horse document vault |
| Stallion breeding report | `FEATURE_STALLION_BREEDING_REPORT` | Preparing an AQHA stallion breeding report or a Jockey Club Report of Mares Bred, agent approval, and the public exists flag |
| Workout videos | `FEATURE_WORKOUT_VIDEOS` | Los Alamitos workout clips, the YouTube allowlist, and `/api/tv/workouts` |
| Workout horse index | `FEATURE_WORKOUT_HORSE_INDEX` | Unclaimed workout-name stubs, their follows, and `/api/workout-horses` |
| Filing wizard | `FEATURE_FILING_WIZARD` | The filing wizard on the website. No routes or tables of its own |

To hide workout videos without deleting them, set `FEATURE_WORKOUT_VIDEOS=off` and restart. Those routes then answer 404. One source can be hidden on its own with `WORKOUTS_SOURCE_LOSALAMITOS=off` or `WORKOUTS_SOURCE_YOUTUBE=off`, or with the admin source toggle. A single clip can be hidden without turning the source off.

To remove the tables, with Jason's approval, after the flag is off and the routes are no longer deployed: apply `migrations/202612120009_workout_videos.down.sql`. It drops the workout tables. It does not delete stored video files or the `workout` notification kind. Keep the down file.

`migrations/202612130001_workout_ingest_errors.sql` adds `workout_ingest_state.last_error` and `workout_clips.horse_name`. Its down file drops those columns only. Run that down before the workout-videos down file. The staff route `POST /api/admin/workouts/ingest` goes away with the workout-videos code. Nothing else is deleted.

To hide the workout horse index, set `FEATURE_WORKOUT_HORSE_INDEX=off` and restart. `/api/workout-horses` then answers 404 and ingest does not create stubs. Staff `GET /api/admin/workout-videos/name-reviews` also answers 404. To remove it, with Jason's approval, after the flag is off: apply `migrations/202612130004_workout_horse_index.down.sql`. It drops the index horses, their follows, the near-name review queue, and the clip pointer. Confirmed links on Stayblz horses stay.

`migrations/202612130006_workout_clip_horse_stub_idx.sql` adds an index on `workout_clip_horses.workout_index_horse_id` and the `workout_horse_page` function the horse page reads. It is applied. Its down file drops the function and the index only. Run that down before the workout-horse-index down file, and only after the horse-page route is no longer deployed.
`FEATURE_FILING_WIZARD` is on only when it is `on`. Leave it unset, or set it to anything else, and restart the API. `GET /api/features` then reports `filingWizard: false`. Nothing is deleted. The filing wizard has no routes of its own.

To take breeding reports off without dropping data, set `FEATURE_STALLION_BREEDING_REPORT=off` and restart. The stallion report routes and `GET /api/public/stallions/:id/breeding-report` then answer 404.

To remove the breeding-report tables, with Jason's approval, after that flag is off and those routes are no longer deployed: apply `migrations/202612120007_stallion_breeding_reports.down.sql`. It drops `breeding_report_agents` and `breeding_reports` only. Keep the down file. Do not run it while the breeding-report code is still serving.

To take the document center off without dropping data, set `FEATURE_REGISTRY_DOCUMENT_CENTER=off` and restart. `GET /api/my-horses/:id/registry-documents` and `GET /api/my-horses/:id/documents` then answer 404.

To remove the document-center tables, with Jason's approval, after that flag is off and the new routes are no longer deployed: apply `migrations/202612120006_registry_document_center.down.sql`. It drops `registry_document_filings` and `horse_documents` only. It does not touch `owner_horse_papers`. Keep the down file. Do not run it while the document-center code is still serving.
Sending a horse to a trainer, vet, or farrier is not behind one of these switches.

## Switch one feature off

1. On the API host, set that one variable to `off`, or remove it. Leave every feature that should stay up set to `on`.
2. Restart the API.
3. Check `GET /api/features`. Only that boolean is false.

Example: `FEATURE_TRANSFERS=off`

## Switch everything in this release off

Set all five variables to `off` and restart. The new screens disappear. Horses, barns, and the rest of Stayblz stay as they were.

## Remove the release completely

Do this only with Jason's approval. Care-network migration `202612120005_care_network.sql` is already applied on production. Do not apply it again.

1. Revert the squash commit of this pull request on `main` and deploy that API. The flags are then gone with the code, so do not leave the new routes running against a database that still has the tables, and do not drop the tables while the new code is still running.
2. Apply `migrations/202612120005_care_network.down.sql` to the database. It deletes the `care` alerts, drops the tables this release added, and drops the columns it added on `owner_horses` and `member_horses`. It does not drop or rename columns that existed before this release.
3. Reload the API schema cache (the down file sends that notice).

The forward test suite does not run `*.down.sql`.

## Auction catalog pages

`FEATURE_AUCTION_ARCHIVE` is on only when it is `on`. Leave it unset, or set it to anything else, and restart the API. `GET /api/horses/:id/catalog-pages` and `GET /api/public/racing/horses/:id/catalog-pages` then answer 404, and `GET /api/features` reports `auctionArchive: false`. Sale results and the private catalog PDFs stay.

Apply, after the auction archive migration:

`migrations/202612130005_auction_catalog_pages.sql`

Undo, with Jason's approval, after the flag is off and those routes are no longer deployed:

`migrations/202612130005_auction_catalog_pages.down.sql`

The down file drops `auction_catalog_pages` only. It does not delete hips, results, or files in `auction-catalogs`.

## Catalog search and search alerts

`FEATURE_AUCTION_ARCHIVE` also covers catalog search. Set it to `off` and `GET /api/search/catalog`, `POST /api/search/alerts`, and `POST /api/catalog-pages/:id/horse` answer 404. The racing and community searches stop adding a catalog group.

Apply, after the catalog-pages migration:

`migrations/202612130006_auction_catalog_search.sql`

Undo, with Jason's approval, after the flag is off:

`migrations/202612130006_auction_catalog_search.down.sql`

The down file drops the search index and `search_alerts`, and the `search` notification kind. It does not delete catalog pages or horses.

## Catalog lookup and pay-per-page

`FEATURE_CATALOG_LOOKUP` is off unless it is exactly `on`. Off, `GET /api/catalog-hips/:id/page`, the unlock and confirm routes, and hip-index hits on catalog search stop. Suggested matches disappear from a horse's catalog pages. Pages already stored stay.

`FEATURE_CATALOG_PAYWALL` is off unless it is exactly `on`. Off means a page that passes the accuracy gate is free and Stripe is not called. On, the price is `CATALOG_PAGE_PRICE_CENTS` (default 1500) plus the card fee of 3.9 percent plus 30 cents, the same half-up rule as `billing_rate`. Fifteen dollars is a fee of 89 cents, total $15.89. The card is captured only after the gate accepts the page and font emphasis is known. A page whose emphasis cannot be read is shown free, with a note to see the official catalog, and is never charged. A failed fetch or a mismatch returns the official link and does not charge.

Apply, after catalog search:

`migrations/202612140001_catalog_hip_index.sql`

`migrations/202612140002_catalog_page_purchases.sql`

Undo, with Jason's approval, after the lookup flag is off:

`migrations/202612140002_catalog_page_purchases.down.sql`

`migrations/202612140001_catalog_hip_index.down.sql`

The down files drop the hip index, suggestions, purchases, and the checksum columns on catalog pages. They do not delete catalog pages or horses.

## Roll back the exact-`on` flag rule

A feature flag is on only when its value is `on` (spaces and letter case ignored). Unset, empty, `true`, `1`, and anything else is off, and that feature's routes answer 404. `FEATURE_CATALOG_PAYWALL` and `FEATURE_FILING_WIZARD` have no route of their own: off is the boolean on `GET /api/features`. `FORMFAV_PUBLIC_MEETINGS` uses the same rule and answers `"disabled"` rather than 404.

To put the old rule back (unset means on; only `off`, `false`, `0`, or `no` means off): revert the commit that introduced this rule, deploy that API, and restart. No migration and no data change.

Flags that used to be on when unset stay off after this deploy unless the API env sets them to `on`.
