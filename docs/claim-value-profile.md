# Claim Game value on a horse profile

The profile reads the Claim Game value saved for that horse. `GET` does not recompute a ratio or call an outside source. An admin gather writes the row from public pages, or from a saved horse record. A fact the saved row does not have is `Not checked`.

Migration `migrations/202612280005_claim_game_value_profile.sql` adds a name key on `claim_game_value_entries` and lets Stayblz AI meter `claiming_value`. It is not applied by deploy. Apply it after `202612280004_claim_game_value.sql` and `202612280003_stayblz_ai.sql`. Until the value tables exist, the profile answers `stored: false` and `unavailable: true`. The AI draft then answers 503 `claim_value_unavailable`.

## Horse profile

`GET /api/public/horses/:id/claim-value`

`:id` is the public profile id (`ff_…`, `gallops|name`, or a horse uuid). No sign-in. The same object is `claimValue` on `GET /api/public/horses/:id/share` when a row is stored.

The public horse profile also carries the Stayblz Score. `GET /api/public/horses/:id/share`, `GET /api/public/racing-horses/share`, `GET /api/public/racing-horses/history`, and this claim-value route add `stayblzScore`, `overallScore`, `scoreTrack`, `dataConfidence`, `dataCoveragePct`, `valueTier`, `valueTierLabel`, `valueTierPhrase`, and `scoreBreakdown`. When the horse is already on the in-memory Claim Game board, history, share, and claim-value copy that card's Stayblz Score. The read matches name and code, checks sire and dam when both are known, and skips an ambiguous match. It does not rebuild the board. With no cached card, history scores from stored Claim Game inputs, and claim-value keeps its saved-fact score. A newer claim row that has no career facts does not hide an earlier row for the same horse. Scoring does not call Equibase, FormFav, or another live source. Empty stored-profile fields are filled on the response from those same stored facts when the horse match is confident. An owner-entered or already stored profile value is left unchanged. With no tag, earnings-per-start and sales history stay at the neutral `0.45` baseline and `dataCoveragePct` counts only the factors that were actually on file.

```json
{
  "stored": true,
  "unavailable": false,
  "horseName": "Value Filly",
  "nameLine": "Value Filly (Army Mule × Party Like Grandma (Desert Party))",
  "pedigree": "Army Mule × Party Like Grandma (Desert Party)",
  "sire": "Army Mule",
  "dam": "Party Like Grandma",
  "damSire": "Desert Party",
  "sex": "filly",
  "sexLine": "Sex: FILLY — breeding-future prospect.",
  "breedingFutureCategory": "breeding_future",
  "breedingFutureLabel": "Breeding-future prospect",
  "gelding": false,
  "age": 3,
  "followPath": "/h/example?promptFollow=1",
  "profilePath": "/h/example?promptFollow=1",
  "updatedAt": "2026-12-18T16:15:00.000Z",
  "reportGenerated": "2026-12-18 09:15 AM MT",
  "notChecked": ["Vet's list: Not checked", "Long layoff: Not checked"],
  "entries": [
    {
      "id": "uuid",
      "raceDate": "2026-12-20",
      "trackName": "Delta Downs",
      "raceNumber": 2,
      "claimingPrice": 55000,
      "tier": "$50k+",
      "standout": false,
      "age": 3,
      "ownBlackType": { "confirmed": true, "text": "At 3: 3rd Mike Lee S", "source": "https://www.pedigreequery.com/example", "status": "At 3: 3rd Mike Lee S" },
      "firstDamBlackType": { "confirmed": true, "text": "At 2: 1st Seeking the Ante S.", "damName": "Party Like Grandma", "source": "https://www.pedigreequery.com/dam", "status": "At 2: 1st Seeking the Ante S." },
      "record": "11 sts: 3-5-3",
      "earningsUsd": 246446,
      "earningsToTag": 4.9,
      "earningsComparedWithTag": "Career earnings $246,446 (4.9x the $55,000 tag)",
      "salesHistory": { "salesPq": "KEESEP'24 $9K", "catalogSales": null, "maxSalePriceUsd": 9000, "sources": [] },
      "saleToTag": null,
      "saleComparedWithTag": null,
      "whyValue": "own black type; career earnings $246,446 (4.9x $55,000 tag).",
      "riskFlags": [],
      "scratched": false,
      "alsoEligible": false,
      "longLayoff": "Not checked",
      "layoffDays": null,
      "lastStartDate": null,
      "vetsList": { "checked": false, "onList": null, "status": "Not checked", "statusNote": "Not checked: HISA Veterinarians' List is not publicly searchable." },
      "sources": ["https://www.pedigreequery.com/example"],
      "checkedAt": "2026-12-18 09:15 AM MT",
      "notChecked": ["Vet's list: Not checked"]
    }
  ]
}
```

A gelding's `breedingFutureLabel` and `sexLine` say `GELDING — NO BREEDING FUTURE`. `gelding` is `true` only when the saved row says so, `false` when the row says the horse is not a gelding, and `null` when sex was not checked. `earningsToTag` and `saleToTag` are the multiples saved on the row. A report import keeps the multiple written in the report. A gather stores the multiple of the published dollars and the claiming price, to one decimal. The profile does not divide them again. `followPath` is the saved Stayblz profile link with `promptFollow=1` when that link was stored. This route does not send a notification.

No saved row, and the id is still a horse:

```json
{ "stored": false, "unavailable": false, "horseName": "Value Filly", "breedingFutureLabel": "Not checked", "gelding": null, "entries": [], "notChecked": ["claiming value"] }
```

An id that is not a horse is 404.

## Claiming-value draft

`POST /api/ai/claim-value`

Stayblz AI access, consent, usage, and payment rules are unchanged. No card answers 402 `PAYMENT_METHOD_REQUIRED`. The model is the configured Grok/xAI provider. The draft uses the saved row only. Earnings, black type, or a sale price sent in the request are not given to the model.

```json
{ "entryId": "uuid of entries[0].id" }
```

`horseId` (the public profile id) or `horseName`, with optional `raceDate` and `trackName`, finds the same saved row. No saved row answers 404 `claim_value_not_stored` and does not call the model.

```json
{
  "draft": true,
  "requiresReview": true,
  "horseName": "Value Filly",
  "nameLine": "Value Filly (Army Mule × Party Like Grandma (Desert Party))",
  "pedigree": "Army Mule × Party Like Grandma (Desert Party)",
  "breedingFutureLabel": "Breeding-future prospect",
  "headline": "Draft for review",
  "explanation": "Own black type against the stored tag. Vet's list: Not checked.",
  "valueVersusTag": ["Career earnings $246,446 (4.9x the $55,000 tag)"],
  "risks": ["Vet's list: Not checked"],
  "notChecked": ["Vet's list: Not checked"],
  "entryId": "uuid",
  "usage": { "feature": "claiming_value" }
}
```

`valueVersusTag` is built from the saved dollars and the saved multiple. The headline and explanation are a draft for review. Nothing is sent to a client.

## Gathering the row

`POST /api/claim-game/value-gather` is admin or superadmin. A member is 403 `value_gather_forbidden`. It saves through the same rows as `POST /api/claim-game/value-reports`. The profile and `POST /api/ai/claim-value` then read those rows. The fields `stored`, `unavailable`, `explanation`, `valueVersusTag`, and `risks` are unchanged.

`{ "cards": [{ "slug": "delta-downs", "date": "2026-12-20", "track": "Delta Downs" }] }` reads up to 4 entries pages and 80 claiming horses.

`{ "records": [] }` saves Danny's per-horse cache records. It does not fetch. Up to 5000 records.

`CLAIM_VALUE_GATHER=off` answers 503 `gather_off` and does not fetch. A test run does not fetch unless a fetcher is installed.

Sources:

- Entries, claiming price, track, date, race, post time, scratches, also-eligible, and main-track-only: `https://entries.horseracingnation.com/entries-results/<track>/<date>`
- Pedigree, sex, own black type, record, earnings, and sales: `https://www.pedigreequery.com/<horse>`
- First-dam black type and the dam's record: that dam's PedigreeQuery page
- Current sex and the last start: `https://www.horseracingnation.com/horse/<name>`
- Stayblz profile link: the same `ff_` id `GET /api/public/racing-horses/share?code=gallops&name=<horse>` builds, with `promptFollow=1`. A local race card fills the trainer and a 30-day start count when Stayblz has the horse.

Kept when the new page is blocked or does not return them: pedigree, first-dam black type and record, past sales, sex for a filly, mare, or confirmed gelding, and the profile link.

Replaced from a page that can be read: entries, claiming price, scratches, also-eligible, main-track-only, layoff, earnings, own black type, and sex for a colt or an entire horse.

A blocked Horse Racing Nation horse page leaves the layoff `Not checked`. A Stayblz card with at least one start in 30 days can mark that layoff as not long, without an exact date. A blocked PedigreeQuery page does not wipe a pedigree, a sale, or earnings already saved.

Vet's list stays `Not checked`. No public list is requested. A saved record that says the horse is on a list is still stored as `Not checked`.

Equibase is not requested. Status stays `not verified`.

This route does not send a notification and does not apply a migration.
