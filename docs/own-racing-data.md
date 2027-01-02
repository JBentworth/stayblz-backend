# Own racing data

Stayblz answers from racing data it is allowed to keep. FormFav is the last backup, used only when that data does not have the requested meeting or race. A stored copy is not requested from FormFav again. No race, horse, result, or price is invented.

## Source order

1. **Stayblz's own published cards.** `racing_days`, `racing_races`, and `racing_runners` when the day is published and `sourceLicensed` allows that source. The Racing API (`theracingapi`) is allowed by its terms for websites. A blank source is a hand-entered card. An Equibase import stays a draft unless `equibase` is listed in `RACING_FEED_LICENSED`. The answer is `saved: true`, `stale: false`, and `source` is the provider name or `stayblz`.
2. **A FormFav body Stayblz already stored.** `formfav_archive`, `formfav_snapshots`, or the catalog tables. Any age is enough. FormFav is not called to refresh it.
3. **FormFav, once,** when nothing above has that request. The body is stored. The next read uses step 2. Identical requests share one in-flight call. A 429 honors `Retry-After` (15 minutes when the header is missing, at most 24 hours) and is not retried.

A page load that already has every requested day stored makes **0** FormFav calls, including after a restart. A cold load of 7 days, 3 codes, and 2 time zones is 42 calls only when none of those days are stored. After that, those 42 are not repeated by the page, the A–Z index, or the capture pass. The index does not re-read a day it already loaded. The capture pass does not fetch a card that is already in `formfav_cards`.

`saved: true` with `stale: false` means Stayblz chose a stored copy. `stale: true` means the copy was served because FormFav did not answer, or a 429 pause is in effect. `FORMFAV_SAVED=off` stops the database read. It is not set by this change.

## Horse Racing Nation

Horse Racing Nation was checked on 2026-12-18 as the first collection source Jason asked to try. It is **not** used to build Stayblz's racing database.

- `https://entries.horseracingnation.com/robots.txt` allows a general crawler except `/session`. It disallows a list of AI crawlers, including `xAI-Grok`, from the whole site.
- The terms at `https://www.horseracingnation.com/content/terms` allow viewing for noncommercial informational purposes only. The text and other materials may not be copied, reproduced, or reused without written permission from Horse Racing Labs, LLC.

Storing those pages as Stayblz's meetings, horses, scratches, and results would be that reuse. Stayblz does not work around the terms or the AI-crawler rule. The purse and claiming fill that already reads an entries page, and only fills an empty price on a card Stayblz already has, is unchanged. It does not add a meeting or a horse.

`FEATURE_ENTRIES_AHEAD` is off unless it is exactly `on`. While it is on, Entries & Results adds a Horse Racing Nation thoroughbred meeting only when FormFav did not already return that track, the day is today or later in Utah, and the card has named runners. When FormFav or the catalog already listed that track, the same cached card fills a race that has no `conditions`, and `sexRestriction` is recomputed from those conditions. Those rows stay in `entries_ahead_cards`. They are not written into `formfav_meetings`. The schedule runs 15 seconds after boot and then every 30 minutes, walks at least 10 days ahead, and stops after 7 empty North American days or 28 days ahead. Each card keeps the published conditions, wager menu, and the track timezone. The same pass may fill optional runner details from Turf Archive's public entries pages and from stored Stayblz pedigree rows. A race read does not fetch Turf Archive. Equibase is not requested. Harness and greyhounds are not on that host.

## What each allowed source supplies

| Source | Why it is allowed | What it supplies | What it does not supply |
|---|---|---|---|
| The Racing API | Pro plan terms allow use in a website. The login has no North America add-on. | Meetings, races, horse names, jockeys, trainers, scratches, results, and purse for the regions the plan includes (Great Britain, Ireland, France, Hong Kong). The existing schedule in `src/lib/racingFeed/pull.ts` collects them. | United States and Canada. |
| Hand-entered published cards | Entered in Stayblz. A blank source may be shown. | The fields that were entered: track, date, race, horse, connections, purse, and a claiming price only when the conditions text published one. | Anything that was not entered. |
| Stored FormFav copy | FormFav's Premium terms allow keeping data obtained on the plan, inside Stayblz. | The meeting list, cards, results, predictions, and stats FormFav already sent. | A refresh of scratches or results after that copy was stored. |
| FormFav live | The same plan. Last backup only. | The same fields, one time, when nothing above has the request. | A second request for data already stored. |

These were checked and are not collected: equibase.com (terms ban scrapers), the USTA site (no copying or redistribution without written approval), Standardbred Canada (personal use only; no retransmission), and NYRA and 1/ST track sites (no robots and no reuse without permission).

## Search and stats

`GET /search`, `GET /older`, `GET /jockey/:name`, `GET /trainer/:name`, `GET /runner/:id`, and `GET /track-bias/:track` read Stayblz's stored results first, including final starts in `results_archive_races`. A jockey or trainer total, a runner's career, and a track's barrier bias are counted only from stored final positions. The same start is counted once when it is already in the catalog, the race history, a published card, or the results archive. A field the stored races do not have stays null or empty: trial form, running style, class profile, and spells are not invented. `bestCondition` and `worstCondition` are set only when a stored track condition exists. The answer is `saved: true`, `stale: false`, `source: "stayblz"`.

If Stayblz has no stored match, a FormFav stats body already archived is used. FormFav is called live only when both are missing. `/older` does not call FormFav when the race history or the stored profiles already have a match.

## Race card results

`GET /api/stayblz-data/formfav/race` fills the results portion from Stayblz's own stored finish before FormFav is asked. A published Stayblz card with finishing positions is used first. Next is an official finish already in `results_archive_races`. Next is a stored FormFav `/results` body whose status is final or abandoned, or whose placings already have a finishing position. A stored official finish is served with `saved: true`, `stale: false`. When that finish came from `results_archive_races`, `source` is `stayblz`. The payload keys stay the same: `form`, `predictions`, and `results` with `status`, `placings`, and the existing money fields. A runner with no stored finish is left out. A missing margin, price, or claiming price stays null. Nothing is invented.

FormFav `/results` is called only when none of those stored copies has that race. An unfinished stored FormFav results body can still refresh on race day until the finish is official. `GET /api/status` reports `formfavUsage`: live FormFav calls in the last hour and the last 24 hours, answers served from the store in the last 24 hours, and the endpoints that still needed FormFav. The counts live in this process and reset on restart. The API key is not included.

This race-card results path reads `results_archive_races` (`migrations/202612280012_results_archive.sql`). A missing table is an empty answer, and FormFav is then asked only when no other stored copy has the finish. `migrations/202612120001_formfav_archive.sql` and `migrations/202612270002_formfav_archive.sql` are not required for the results-archive read. They are still required to serve a stored FormFav `/form`, `/predictions`, or `/results` body, and the catalog copy of those bodies.

## Race card form

FormFav `/form` supplies the race card itself: runners, jockeys, trainers, and, when FormFav sent them, `form`, `last20Starts`, stats, speed map, class profile, and badges. A stored `/form` body, a catalog card, or a published Stayblz card can already answer without that call. Published cards and many catalog rows have no form figures.

Skipping FormFav `/form` just because some runners have stored finishes would hide the card whenever nothing else has that race. That would show less than today. The card sources stay the same. After the card is chosen, an empty `form` or `last20Starts` is filled from Stayblz's stored finals: catalog entries, race history, published cards, and `results_archive_races`, with the same start counted once. Only starts before the race date are used. Figures are oldest first. A finish of 10th or worse is `0`. A break is not stored, so `X` is never written. A FormFav form string already on the card is kept. Speed map, running style, class profile, badges, and stats stay null when they were not stored. When this fill runs on a saved card, the answer is `saved: true`, `stale: false`, `source: "stayblz"`.

FormFav `/form` is still called when no stored card has that race. The fill is counted in `formfavUsage.servedFromStoreLast24h`. No new migration is required. A missing results-archive table is an empty answer.

## What still needs FormFav

United States and Canada entries, scratches, and the meeting list, until a published Stayblz card or a licensed North America feed has that day. The race card itself, including FormFav `/form`, when no published card, catalog card, or stored FormFav form body has that race. A race-card result only when Stayblz has no published finish, no `results_archive_races` finish, and no stored FormFav results body. Predictions. Form figures and last-20 only when the card has none and Stayblz has no stored finishes for that horse. Speed map, class profile, and badges. Career rates and track bias only when Stayblz has no stored final results and no archived FormFav body. Greyhounds. A day nobody has stored yet.

## What works without a live FormFav answer

A missing key, a refused key (401), a timeout, a quota response (429), or another upstream error can still be filled from data Stayblz already kept, including a copy that is older than the refresh window:

| Feature | Saved source | If nothing is stored |
|---|---|---|
| Entries & Results meetings | `formfav_archive` or `formfav_snapshots` for that day, code, and zone; otherwise `formfav_meetings` and `formfav_cards`. A restart does not drop that copy. The in-memory day hold is only a last resort. | 503 `FormFav data isn't available right now.` |
| Race card, predictions, results | The saved `/form`, `/predictions`, and `/results` bodies. Otherwise `formfav_cards`, `formfav_entries`, and `formfav_predictions`. Otherwise one published `racing_races` card when the date, race, and track match and a second track does not. An official finish in `results_archive_races` fills `results` when those copies have no finishing positions. Empty runner `form` and `last20Starts` are filled from stored finals before the race date. | 503. A live 404 stays 404. |
| Horses A–Z, horse page, overview, jockey and trainer lists | The index reads the same saved meeting and result bodies. A failed day can be rebuilt from the catalog. Finished days already in the race history and in the private day store stay. | The list is empty and the page says racing is still loading or unavailable. |
| Jockey and trainer pages | The saved stats body. If that is missing and the person is in the index or the race history, the page shows that record and `noStats`. | 503, or 404 when Stayblz has never stored them. |
| Search | The saved search body. Otherwise names already in the race history. A history horse has no FormFav id. | 503. |
| Runner career and track bias | The saved stats body only. | 503. |
| Virtual Stayblz racing horses and linking | The index and the race history. Linking does not require a live key when the horse is already in one of those. | 503 `Race data isn't available right now.` |
| Linked-horse sync | The race card path above. | That horse is skipped until a card is stored. |
| Claim Game board and entries scan | Already read `formfav_meetings`, `formfav_cards`, `formfav_entries`, and published racing rows. They do not call FormFav. The scan includes `savedAt` when a row has one. | Empty, with the existing empty reason. |
| Public meetings `formfav` block | Shown only when `FORMFAV_PUBLIC_MEETINGS` is exactly `on` and the key is set, from the index. An outage that filled the index marks `saved` and `savedAt`. | `unavailable`. A missing key stays unavailable. |

Horse Racing Nation still fills an empty purse or claiming price on a US or Canada thoroughbred race whose page Stayblz already reads. It does not add a meeting or a horse. Harness and greyhounds are not read from Horse Racing Nation.

`saved: true` and `savedAt` mean the copy came from the database. `stale: true` with `saved: false` means the last copy held in this process. `FORMFAV_SAVED=off` stops the database read. It is not set by this change.

`GET /api/status` keeps `raceData` (`on`, `off`, `checking`, `failing`). `raceDataDetail.reason` is `missing_key`, `refused`, `timeout`, `quota`, or `upstream`. `formfavUsage` counts live FormFav calls and answers served from the store in this process. The API key is not logged or returned.

## Why the 18 December 2026 outage looked like a total failure

The Entries & Results page calls `GET /api/stayblz-data/formfav/meetings`. At 1:30 PM MT the previous process still had some meetings in memory, so the page showed 29 meetings and "Some meetings couldn't be loaded." The API was redeployed at 1:29 PM MT as `b414e268aaf6`. That restart cleared the in-memory day hold. The next request returned 503 `FormFav data isn't available right now.`

At 1:41 PM MT, `GET /api/status` still said `raceData: "checking"` with the server and database up. `checking` means the key is set and this process has not yet recorded a successful FormFav answer or a 401. It is not a missing key (`off`) and not a refused key (`failing`).

An unauthenticated request to FormFav's meetings URL at that time returned 401 in under a second, so FormFav's API itself was answering. The old code turned a timeout, a 429 quota response, and any other non-401 error into the same 503 and left `raceData` on `checking`. Those three are now separate on `raceDataDetail`. Which of them the production host received is not in this repository. The partial list before the restart fits a quota or another non-401 failure partway through the day's lookups, and it also fits timeouts. It does not fit a missing key or a 401.

## What still comes only from FormFav

These are empty unless FormFav sent them and Stayblz kept that response. They are not estimated, and they are not scraped from equibase.com.

- The United States and Canada meeting list, unless a published Stayblz card or a saved FormFav body exists. Horse Racing Nation is not collected.
- Harness entries, and any thoroughbred horse that was never on a published Stayblz card or a saved FormFav card.
- Model predictions, win and place probabilities, and rank.
- Form figures and last-20, when the card has none and Stayblz has no stored finishes for that horse. Speed map, class profile, and badges stay FormFav-only.
- A race-card finish, until a published card, `results_archive_races`, or a stored FormFav results body has it.
- Jockey and trainer career rates beyond the starts Stayblz counted.
- A runner's career stats and track bias, when Stayblz has no stored final results and no archived FormFav body.
- Morning line, owner, breeder, broodmare sire, and surface, unless FormFav sent them or one published racing card matches the date, race, track, and horse. That match already exists. State bred stays empty.
- Greyhounds. FormFav has no North American greyhound meetings.

## Plan to need FormFav less

1. Keep every successful FormFav body, and read it before calling FormFav again. `formfav_archive` and `formfav_snapshots` already do that, and the catalog tables are the structured copy. Production needs `migrations/202612120001_formfav_archive.sql` and then `migrations/202612270002_formfav_archive.sql`. They are not applied by deploy. Actions → "Apply FormFav archive database" can apply those two files only, when someone starts it by hand. This change does not start it. Do not prune the rows. FormFav's terms allow keeping data obtained on the Premium plan; the copy stays inside Stayblz and is not resold.
2. Do not collect Horse Racing Nation pages into the racing database. The terms forbid copying and reuse without written permission. The existing purse and claiming fill stays a fill of an empty price. It does not add horses. Do not follow a redirect, do not work around a block, and do not treat a starter-allowance dollar as a claiming price.
3. Keep the racing-feed importer (`src/lib/racingFeed`, `docs/racing-data-feed.md`) for cards The Racing API is licensed to supply. The login has no North America add-on. Do not scrape equibase.com. An Equibase file stays a draft until `equibase` is listed in `RACING_FEED_LICENSED`.
4. Pedigree stays a pedigree source. The unmerged Claim Game gather (backend PR 157) reads PedigreeQuery and Horse Racing Nation for a value profile. It is not an entries feed. Do not start a second gather.
5. Each day, serve a published Stayblz card first, then a stored FormFav copy of any age. Call FormFav only when both are missing. Do not refresh a stored day from FormFav in the background.
