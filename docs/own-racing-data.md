# Own racing data

Stayblz serves racing data it already stored, and calls FormFav only when that copy is missing or still able to change. A finished past day that is already stored is not requested again. No race, horse, or price is invented.

## Stored first

A page load reads the saved copy before it calls FormFav. The same rule covers meetings, race cards, predictions, results, search, runner and person stats, track bias, the A–Z index, and the capture pass. Identical requests share one in-flight call. A successful FormFav body is still copied into the archive.

FormFav is called only when:

- Stayblz has no stored body for that exact request, or
- the copy is for today or a later day and is older than 15 minutes (entries, scratches, and the card), or
- a result is not final and the copy is older than 5 minutes.

It is not called when:

- the racing day is before yesterday in New York and a copy is stored,
- the stored result is `final` or `abandoned`,
- the stored copy is still inside the window above,
- FormFav just answered 429. `Retry-After` pauses every FormFav call (15 minutes when the header is missing, and never longer than 24 hours). The pause is not a retry loop.

A 404 or a rejected request is not replaced with a different race. If nothing is stored and FormFav does not answer, the response is still 503.

`saved: true` with `stale: false` means Stayblz chose the stored copy and did not need a refresh. `saved: true` with `stale: true` means the copy was served because FormFav did not answer, or because a 429 pause is in effect. `savedAt` is when that copy was stored. `FORMFAV_SAVED=off` stops the database read. It is not set by this change.

On a cold server, one Entries & Results load for seven days, three codes, and two time zones is 42 FormFav calls when none of those days are stored. After they are stored, a day before yesterday costs 0 calls on later loads, including after a restart. Today and the days ahead cost 0 calls until the 15-minute window passes, then one call per day, code, and zone. Opening one race is 3 calls (form, predictions, results) only when those bodies are missing or due for a refresh. A final result stays at 0. The index refresh still re-reads an unfinished day. It skips a day the archive already holds inside that window.

## What works without a live FormFav answer

A missing key, a refused key (401), a timeout, a quota response (429), or another upstream error can still be filled from data Stayblz already kept, including a copy that is older than the refresh window:

| Feature | Saved source | If nothing is stored |
|---|---|---|
| Entries & Results meetings | `formfav_archive` or `formfav_snapshots` for that day, code, and zone; otherwise `formfav_meetings` and `formfav_cards`. A restart does not drop that copy. The in-memory day hold is only a last resort. | 503 `FormFav data isn't available right now.` |
| Race card, predictions, results | The saved `/form`, `/predictions`, and `/results` bodies. Otherwise `formfav_cards`, `formfav_entries`, and `formfav_predictions`. Otherwise one published `racing_races` card when the date, race, and track match and a second track does not. | 503. A live 404 stays 404. |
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

`GET /api/status` keeps `raceData` (`on`, `off`, `checking`, `failing`). `raceDataDetail.reason` is `missing_key`, `refused`, `timeout`, `quota`, or `upstream`. The API key is not logged or returned.

## Why the 18 December 2026 outage looked like a total failure

The Entries & Results page calls `GET /api/stayblz-data/formfav/meetings`. At 1:30 PM MT the previous process still had some meetings in memory, so the page showed 29 meetings and "Some meetings couldn't be loaded." The API was redeployed at 1:29 PM MT as `b414e268aaf6`. That restart cleared the in-memory day hold. The next request returned 503 `FormFav data isn't available right now.`

At 1:41 PM MT, `GET /api/status` still said `raceData: "checking"` with the server and database up. `checking` means the key is set and this process has not yet recorded a successful FormFav answer or a 401. It is not a missing key (`off`) and not a refused key (`failing`).

An unauthenticated request to FormFav's meetings URL at that time returned 401 in under a second, so FormFav's API itself was answering. The old code turned a timeout, a 429 quota response, and any other non-401 error into the same 503 and left `raceData` on `checking`. Those three are now separate on `raceDataDetail`. Which of them the production host received is not in this repository. The partial list before the restart fits a quota or another non-401 failure partway through the day's lookups, and it also fits timeouts. It does not fit a missing key or a 401.

## What still comes only from FormFav

These are empty unless FormFav sent them and Stayblz kept that response. They are not estimated, and they are not scraped from equibase.com.

- The meeting list itself, unless a saved FormFav body or catalog row exists. Horse Racing Nation does not supply the list.
- Harness entries, and any thoroughbred horse that was never in a saved card. Horse Racing Nation is not used to invent a horse.
- Model predictions, win and place probabilities, and rank.
- Form figures, last-20, speed map, class profile, and badges.
- Jockey and trainer career rates beyond the starts Stayblz counted.
- A runner's career stats and track bias.
- Morning line, owner, breeder, broodmare sire, and surface, unless FormFav sent them or one published racing card matches the date, race, track, and horse. That match already exists. State bred stays empty.
- Greyhounds. FormFav has no North American greyhound meetings.

## Plan to need FormFav less

1. Keep every successful FormFav body, and read it before calling FormFav again. `formfav_archive` and `formfav_snapshots` already do that, and the catalog tables are the structured copy. Production needs `migrations/202612120001_formfav_archive.sql` and then `migrations/202612270002_formfav_archive.sql`. They are not applied by deploy. Actions → "Apply FormFav archive database" can apply those two files only, when someone starts it by hand. This change does not start it. Do not prune the rows. FormFav's terms allow keeping data obtained on the Premium plan; the copy stays inside Stayblz and is not resold.
2. Keep using Horse Racing Nation for US and Canada thoroughbred purse and claiming price, on the entries pages the server already requests. Do not follow a redirect, do not work around a block, and do not treat a starter-allowance dollar as a claiming price. Adding horse names from those same pages is a later step and has to use the fields the page actually published.
3. Keep the racing-feed importer (`src/lib/racingFeed`, `docs/racing-data-feed.md`) for cards The Racing API is licensed to supply. The login has no North America add-on. Do not scrape equibase.com. An Equibase file stays a draft until `equibase` is listed in `RACING_FEED_LICENSED`.
4. Pedigree stays a pedigree source. The unmerged Claim Game gather (backend PR 157) reads PedigreeQuery and Horse Racing Nation for a value profile. It is not an entries feed. Do not start a second gather.
5. Each day, serve the stored copy first. Call FormFav only for a missing body or for entries, scratches, and results that can still change. Then fill only the gaps a licensed or already-connected source can fill. When a source can carry a field on its own, stop requesting that field from FormFav.
