# Claim Game value report

The board still returns every field it returned before. A horse from an imported value report adds the fields below. A horse that is not in a value report has `value: null`.

Prices, black type, ratios, and "Not checked" lines are copied from the imported report. A ratio is the multiple written in that horse's `why_value` line. It is not recalculated. A check the report left undone stays "Not checked".

Migration `migrations/202612280004_claim_game_value.sql` is not applied by deploy. Until it is applied, the board still answers and `valueTiers` is `[]`. Import then answers 503 `claim_game_unavailable`.

## Access

Unchanged. $99/month, a stored consent, and 402 `PAYMENT_METHOD_REQUIRED` with `returnTo` `/billing/methods?returnTo=/claim-game` when a regular member has no card, no US bank account, and no active Pro subscription. An admin, a superadmin, or an email in `CLAIM_GAME_COMPLIMENTARY_EMAILS` is complimentary. Historical races are not charged. A past race can sit in the stored report and is left off the board. Saving a watch or a status on a past race answers 409 `historical_race`.

## Import request

`POST /api/claim-game/value-reports`

Admin or superadmin only. Anyone else gets 403 `value_report_forbidden`. The body is the report JSON file itself, up to 16 MB. Send the file again to update the same horses. The same horse in the same race is one row.

```json
{
  "meta": {
    "title": "Stayblz Claim Game: Value Claimers Report with Stayblz Links, Fri Dec 18 - Sun Dec 20, 2026",
    "generated": "2026-12-18 09:15 AM MT",
    "scope": "Thoroughbred claiming ...",
    "counts": { "claiming_races": 195 },
    "vets_list_note": "Not checked: ...",
    "layoff_threshold_days": 90
  },
  "counts": { "total_entries": 1749, "unique_horses_cached": 1743 },
  "standouts_by_tier": {
    "$50k+": [{ "horse": "Party in the Army", "date": "2026-12-20", "race": 9, "track": "Belmont Park", "claiming_price": 55000 }]
  },
  "inventory": {
    "$50k+": [],
    "$25k-$49k": [],
    "$10k-$24k": [],
    "Under $10k": []
  }
}
```

`meta.title` and `meta.generated` are required. `inventory` is the horses grouped by those four tiers. Each horse uses the report's fields: `horse`, `entry`, `sex`, `pedigree`, `stayblz`, `value_evidence`, `why_value`, `layoff`, `vets_list`, `equibase_status`, `hrn_url`, `age_2026`, `is_mto`.

A horse with no name, no race date, no track, or no claiming price is skipped and listed. It is not invented. A tier must be one of the four labels. Standouts are the horses named in `standouts_by_tier` for that tier, date, and race.

Response `201`:

```json
{
  "report": {
    "id": "uuid",
    "sourceKey": "64 hex characters from the title and generated time",
    "title": "Stayblz Claim Game: Value Claimers Report ...",
    "generated": "2026-12-18 09:15 AM MT",
    "windowStart": "2026-12-18",
    "windowEnd": "2026-12-20",
    "entryCount": 1749,
    "kind": "value_report",
    "racesScanned": 195,
    "horsesScanned": 1743,
    "claimersScouted": 1749
  },
  "saved": 1749,
  "inserted": 1749,
  "updated": 0,
  "removed": 0,
  "skipped": [{ "horse": "No Price", "reason": "The claiming price is missing." }]
}
```

Sending the same file again returns `inserted: 0` and `updated` equal to the horses still in the file. A horse dropped from the file is `removed` from that report. A member's status on a horse that remains is kept.

## Board response

`GET /api/claim-game/board`

A start stays until its printed post time in the track time zone. A harness clock with no AM/PM, such as Meadowlands `6:20`, is that night card's PM post. The stored `postTime` is not rewritten. With no post time, the start drops when its result chart or a later race on the same card is posted; otherwise it stays through that track's racing day. Harness runners stay on the board with the other upcoming entries.

Existing fields on every entry stay: `horseKey`, `horseName`, `sire`, `dam`, `damSire`, `sex`, `age`, `trackName`, `trackSlug`, `raceNumber`, `raceDate`, `postTime`, `claimingPrice`, `purse`, `raceConditions`, `isOptionalClaiming`, `optionalClaimingNote`, `optionalClaimNote`, `reEntered`, `reEnteredNote`, `notChecked`, `watchlistItem`, `claimingLabel`, `summaryNotes`, `crossNotes`, `scoutAgentName`, `scoutBriefId`, `reportId`, `reviewStatus`, `equibaseUrl`, `source`.

`tiers` is still the five bands (`Under $15,000` through `$100,000+`), each with `id`, `label`, `min`, `max`, `minPrice`, `maxPrice`, and `entries`.

Added on the board:

- `valueTiers`: the report's four bands, in this order, omitting an empty band. Same entry objects as `tiers`. Inside a band the order is the report's order: standouts, then breeding-future horses, then ridglings and unverified sex, then geldings.
- `valueCount`: how many entries on this board have a `value` object.
- `filters.reportId`: the report id when the query sent one.

Imported horses are listed once, in `valueTiers`. `tiers` still lists upcoming horses that are not in the imported report. The board reads the saved columns the page uses and does not send the stored import blob. Shared horse rows are kept in memory for 60 seconds and cleared when a report is imported. A member's review rows are read on each request. Long black-type and why-value lines on the board are shortened; the horse profile still returns the full saved text. Own and first-dam black type also come from stored stakes finishes already on file for that horse or dam. An unknown stored black-type row does not clear a result already on the entry. A stakes start with no finish stays unknown. Stored FormFav form copies can add a stakes finish from `recentStarts` already saved. Older careers and first dams are filled from PedigreeQuery when that page can be read, and the result is kept in `claim_game_pedigree_cache`. FormFav is not called for this fill.

`GET /api/claim-game/board?reportId=<value report id>` returns that report's upcoming horses only. A scout-report id does not remove horses. `?sex=filly_mare` is fillies and mares. `?sex=colt_gelding` is colts, geldings, ridglings, and entire horses. `?sex=filly` still means a sex that starts with "filly".

`?signal=` and `?signals=` accept a comma-separated OR list. Existing tokens stay: `own` / `ownBlackType`, `dam` / `damBlackType`, `drop` / `classDrop`, `breeding` / `breedingUpside`, `standout`. `stakes_sibling` (also `stakesSibling`) keeps horses with a verified notable first-dam sibling.

Every board entry and weekly pick now also returns:

| Field | Meaning |
| --- | --- |
| `hasStakesSibling` | True when a stored first-dam sibling, catalog produce name, or stored `family.siblings` name is a stakes winner, graded stakes runner, high career earner (`$100,000+`), or high seller (`$75,000+`). The claiming horse is never counted as its own sibling. |
| `notableSiblings` | Top 1–3 of those siblings. Picks include `name`, `relation` (`full-sibling`, `half-sibling`, or `sibling`), `stakesWinner`, `gradedStakes`, `stakesNote`, `earningsUsd`, `salePriceUsd`, `saleLabel`, and `summary`, with a missing fact as `null`. The board keeps `name`, `relation`, `stakesWinner`, `gradedStakes`, and `summary` so a 60-horse page stays lean. |
| `stakesSiblingSummary` | One-line callout from the top sibling, such as `Half-sibling to Art Star (G1W, $4.2M)`, or `null`. |
| `raceUpsideScore` | 0–100 keep-and-run score from earnings vs. tag, win/ITM record, class drop, own black type, and an active claiming profile. |
| `auctionUpsideScore` | 0–100 flip / broodmare score from filly/mare value, own and first-dam black type, notable siblings, sale vs. tag, and stored sire or damsire quality. |
| `upsideStrategy` | `race`, `auction`, `dual`, or `watch`. |
| `upsideStrategyLabel` | `Race Upside`, `Auction Flip`, `Dual Upside (Race + Flip)`, or `Value Watch`. |
| `upsideSummary` | One sentence that quotes the stored facts behind that strategy. |

Sibling matching and both upside scores read stored rows only. They do not scrape a live catalog or race page on the board or picks request. `pickScore` adds 4, 6, or 8 for a notable sibling, below own black type (`+25`) and a full earnings multiple (`+30`). After that stored check, the Stayblz Score female-family factor uses the notable-sibling count, and picks report `siblingsAvailable` plus `siblingsNote`.

### Entry fields added for a value horse

| Field | Meaning |
| --- | --- |
| `id`, `valueEntryId`, `scoutBriefId` | The value row. Status and barn notes are saved here. |
| `publishedBriefId` | Danny's scout brief when this horse also has one. |
| `pedigree` | `Sire x Dam, by Dam Sire`, as written. |
| `trainer`, `jockey` | From the entry. |
| `postTime` | The report's Mountain Time line, such as `Sun Dec 20 1:40 PM MT`. |
| `purse` | Whole dollars when the report printed `$87,000`. Otherwise null. |
| `optionalClaimNote` | The report's optional-claiming flag when it has one. |
| `summaryNotes` | `why_value`, unless a scout brief already wrote a summary. |
| `blackTypeNotes` | Own black type, then the first dam's black type, when the report printed them. |
| `riskNotes` | The report's flags, layoff line, and vet's-list note. |
| `status`, `reviewStatus` | This member's pipeline: `new`, `shortlisted`, `watching`, `claimed`, `dismissed`. |
| `managerNotes` | This member's barn notes. |
| `salesChecked` | True when the report listed a sale, or this member checked the box. |
| `vetChecked` | True only when a vet's list was checked. This report's vet line stays false. |
| `notChecked` | Short tokens still used by the board: `sales`, `vet`, `layoff`, `equibase`. |
| `formfavCode` | `gallops` or `harness` when the Stayblz share link says so. |
| `stayblzProfileUrl` | The `https://stayblz-app.com/h/...?promptFollow=1` link. |
| `source` | `value_report` when the horse was not already on a FormFav or racing card. |
| `scoutBrief` | The same notes, so the current card can show black type and risk. `scoutAgentName` is not set to Danny. |

`value` is null when the horse is not in an imported report. Otherwise:

```json
{
  "tier": "$50k+",
  "standout": true,
  "standoutRank": 1,
  "sortIndex": 1,
  "breedingFutureCategory": "breeding_future",
  "sex": "filly",
  "sexLine": "Sex: FILLY — breeding-future prospect.",
  "isGelding": false,
  "age": 3,
  "race": {
    "track": "Belmont Park",
    "trackSlug": "belmont-park",
    "date": "2026-12-20",
    "raceNumber": 9,
    "program": "2",
    "postTime": "Sun Dec 20 1:40 PM MT",
    "postTimeLocal": "3:40 PM track local",
    "distanceSurface": "6F, All Weather Track",
    "conditions": "$55,000 Allowance Optional Claiming",
    "restrictions": "Open | 3 Year Olds And Up",
    "claimingPrice": 55000,
    "purse": "$87,000",
    "purseAmount": 87000,
    "optionalClaiming": true,
    "optionalClaimNote": "OPTIONAL CLAIMING: Confirm claim eligibility ...",
    "alsoEligible": false,
    "scratched": false,
    "scratchNote": null,
    "trainer": "Jeremiah C. Englehart",
    "jockey": "Samuel Marin",
    "entriesSource": "https://entries.horseracingnation.com/entries-results/belmont-park/2026-12-20"
  },
  "pedigree": { "sire": "Army Mule", "dam": "Party Like Grandma", "damSire": "Desert Party", "line": "Army Mule x Party Like Grandma, by Desert Party", "status": "verified (PedigreeQuery, sire matches entries)", "source": "https://www.pedigreequery.com/party+in+the+army" },
  "ownBlackType": { "confirmed": true, "text": "At 3: 3rd Mike Lee S (Sar,rB,7fD)", "source": "https://www.pedigreequery.com/party+in+the+army" },
  "firstDam": { "damName": "Party Like Grandma", "damBlackTypeConfirmed": true, "damBlackTypeText": "At 2: 1st Seeking the Ante S.; 3rd Shesastonecoldfox S", "damEarningsUsd": 149805, "checked": true, "sources": ["https://www.pedigreequery.com/party+like+grandma"] },
  "record": "11 sts: 3-5-3",
  "earningsUsd": 305231,
  "earningsToTag": 5.5,
  "salesHistory": { "salesPq": null, "catalogSales": null, "maxSalePriceUsd": null, "sources": [] },
  "saleToTag": null,
  "whyValue": "own black type; black-type first dam; career earnings $305,231 (5.5x $55,000 tag).",
  "valueScore": 119,
  "riskFlags": ["OPTIONAL CLAIMING: Confirm claim eligibility (entries do not show whether this horse is entered for the tag)"],
  "reEntered": false,
  "reEnteredNote": null,
  "layoff": { "checked": false, "method": "not_checked", "thresholdDays": 90, "lastStartDate": null, "daysSinceLastStart": null, "isLongLayoff": null },
  "vetsList": { "checked": false, "onList": null, "statusNote": "Not checked: HISA Veterinarians' List is not publicly searchable; ...", "sources": [] },
  "notChecked": ["vet", "layoff", "equibase", "sales"],
  "notCheckedNotes": ["Not checked: HISA Veterinarians' List is not publicly searchable; ...", "Layoff: not_checked", "Equibase: not verified"],
  "sources": { "pedigree": "https://www.pedigreequery.com/...", "entries": "https://entries.horseracingnation.com/...", "hrn": "https://www.horseracingnation.com/horse/...", "equibase_status": "not verified" },
  "stayblzProfileUrl": "https://stayblz-app.com/h/...?promptFollow=1",
  "stayblz": { "profileUrl": "https://stayblz-app.com/h/...?promptFollow=1", "matchedTrainer": true, "trainer": "Jeremiah C Englehart", "hasRaceData": true, "profileHasValueLogic": false },
  "equibaseStatus": "not verified",
  "hrnUrl": "https://www.horseracingnation.com/horse/Party_In_The_Army",
  "formfavCode": "gallops",
  "blackTypeNotes": "At 3: 3rd Mike Lee S (Sar,rB,7fD)\nFirst dam (Party Like Grandma): At 2: 1st Seeking the Ante S.; 3rd Shesastonecoldfox S",
  "riskNotes": "OPTIONAL CLAIMING: ...\nLayoff: not_checked\nNot checked: HISA ..."
}
```

`breedingFutureCategory` is `breeding_future`, `ridgling`, `unverified`, or `gelding`. A gelding's `sexLine` keeps `GELDING — NO BREEDING FUTURE`. `earningsToTag` and `saleToTag` are null when that line did not state a multiple.

## Acting on a horse

`PATCH /api/claim-game/scout-briefs/<id>` with the entry's `id`. The same route also accepts that horse's watchlist id or horse key, including a key whose `|` is still `%7C`. A watched horse with no value-report row stores status on that member's watchlist. The route does not invent a value entry.

```json
{ "status": "shortlisted", "managerNotes": "Claim if the price holds." }
```

`status` is `new`, `shortlisted`, `watching`, `claimed`, or `dismissed`. `targeting` is stored as `shortlisted`. `passed` is stored as `dismissed`. The row is this member's. Another member still sees `new` until they choose. The caller must already be unlocked (consent and a card, Pro, or complimentary access).

Watch & Alert is the existing watchlist. The board accepts the website's names as well as the older ones: `track` or `trackName`, `notes` or `scoutNotes`, `stallionCrossNote` or `crossNote`, `postTimeAlert` or `alertBeforePost`. Sending `entryId` as the value row id attaches the watch to that horse. Each watchlist item returns `entryId`, `postTimeAlert`, and `alertBeforePost`. `PATCH` with `alertBeforePost` updates the alert and leaves the horse on My Targets. `PATCH` with `postTimeAlert: false`, `watch: false`, or `DELETE` removes it. `DELETE` accepts the watch id, the value-entry id, or the horse key.

My Targets also answers at `GET`/`POST /api/claim-game/targets` and `PATCH`/`DELETE /api/claim-game/targets/:id`. Those routes use the same saved rows as `/watchlist`. `GET /api/claim-game/targets` returns `{ items, targets }` with the same array. `GET /api/claim-game/watchlist` still returns `{ items }`. Each row keeps the saved watch fields and adds the card snapshot:

```json
{
  "id": "watch-uuid",
  "horseKey": "value-filly|2026-12-27|los-alamitos",
  "horseName": "Value Filly",
  "raceDate": "2026-12-27",
  "trackName": "Los Alamitos",
  "raceNumber": 4,
  "claimingPrice": 16000,
  "claimingLabel": "CLAIM FOR $16,000",
  "sire": "Real Stallion",
  "dam": "Real Dam",
  "damSire": "Real Damsire",
  "pedigree": "Real Stallion × Real Dam, by Real Damsire",
  "sex": "filly",
  "age": 4,
  "sexLabel": "Filly",
  "sexAgeLabel": "Filly — 4yo",
  "record": "11 sts: 3-5-3",
  "recordLine": "11 sts: 3-5-3",
  "earningsUsd": 96000,
  "earningsToTag": 6,
  "salesHistory": { "salesPq": "KEESEP 24 $90K", "catalogSales": null, "maxSalePriceUsd": 90000 },
  "salesHistoryText": "KEESEP 24 $90K",
  "salePriceUsd": 90000,
  "trainer": "Value Trainer",
  "jockey": null,
  "postTime": "1:40 PM MT",
  "postTimeLocal": null,
  "pickScore": 72,
  "valueScore": 88,
  "whyPills": ["Earned 6× tag", "Black-type placed", "Black-type dam"],
  "whySummary": "Value Filly has earned $96,000 against a $16,000 tag (6× the tag).",
  "ownBlackType": true,
  "damBlackType": true,
  "ownBlackTypeText": "At 3: 3rd Mike Lee S",
  "damBlackTypeText": "Dam stakes winner",
  "firstDamText": "Dam stakes winner",
  "stayblzProfileUrl": "/h/value-filly",
  "profilePath": "/h/value-filly",
  "equibaseUrl": "https://www.equibase.com/profiles/Results.cfm?type=Horse&refno=99",
  "formfavCode": "gallops",
  "alertBeforePost": true,
  "postTimeAlert": true,
  "notes": null,
  "entry": {}
}
```

`stayblzProfileUrl` is a Stayblz path. A stored report URL such as `https://stayblz-app.com/h/value-filly?promptFollow=1` becomes `/h/value-filly`. A stored `/p/:id` path is kept. When no stored Stayblz link exists, the path is the `/h/ff_…` id computed from the horse name, FormFav code, and trainer. Older saved rows hydrate on read from stored value, FormFav, and runner facts. `POST` fills blank sire, dam, dam sire, claiming price, and Equibase from that snapshot. The nested `entry` object repeats the same card fields.

Track in Virtual Stayblz uses `horseName` and `formfavCode` when the report's Stayblz link included them. This route does not create the Virtual Stayblz horse.

## Loading the December 18 report

The tables are applied by Actions → "Apply Claim Game database". That workflow does not load this report. The report JSON is not in the repository. After the tables exist, load the file in either of these ways.

### Admin request

An admin session posts the file:

```
POST /api/claim-game/value-reports
Content-Type: application/json
```

The body is `claimers-report-2026-12-18-value.json` with no wrapper. Run it again any time. It updates the same horses.

### Hand-run workflow

Actions → "Import Claim Game value report" is `workflow_dispatch` only. It never runs on push. This repository is public, so do not commit the JSON.

1. Put `claimers-report-2026-12-18-value.json` at an HTTPS URL the GitHub runner can download. The file must be the report object itself, up to 16 MB. A short-lived signed URL is enough. Do not put a password in the URL.
2. Open Actions → "Import Claim Game value report" → Run workflow.
3. Set `report_url` to that HTTPS address.
4. Set `actor_email` to the Stayblz admin or superadmin who should be recorded as the importer.
5. Start the run only after this workflow is on `main`. GitHub does not offer a manual run of a new workflow until the file exists on the default branch.

The runner downloads the file on the GitHub runner, copies it to the API server, and calls the same `importValueReport` function as `POST /api/claim-game/value-reports`. That function writes the report row, then saves horses in batches of 25, then removes horses that file no longer includes. A batch that times out is tried again. The log prints progress every 10 batches. It reads Supabase settings from the server `.env` and does not print them. It does not apply migrations, change flags, reload the API, or gather horse data. The log prints the report id, saved, inserted, updated, removed, and skipped counts. A save failure prints a redacted database code and hint, and the caller still sees `The value report couldn't be saved. Try again.`

This repository is public, so the `report_url` value is visible on the Actions run. Use a short-lived link and take the hosted file down after the import. The December 18 file stays outside git.
