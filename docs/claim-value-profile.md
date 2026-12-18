# Claim Game value on a horse profile

The profile reads the Claim Game value saved by `POST /api/claim-game/value-reports`. It does not recompute a ratio or call an outside source. A fact the saved row does not have is `Not checked`.

Migration `migrations/202612280005_claim_game_value_profile.sql` adds a name key on `claim_game_value_entries` and lets Stayblz AI meter `claiming_value`. It is not applied by deploy. Apply it after `202612280004_claim_game_value.sql` and `202612280003_stayblz_ai.sql`. Until the value tables exist, the profile answers `stored: false` and `unavailable: true`. The AI draft then answers 503 `claim_value_unavailable`.

## Horse profile

`GET /api/public/horses/:id/claim-value`

`:id` is the public profile id (`ff_…`, `gallops|name`, or a horse uuid). No sign-in. The same object is `claimValue` on `GET /api/public/horses/:id/share` when a row is stored.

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

A gelding's `breedingFutureLabel` and `sexLine` say `GELDING — NO BREEDING FUTURE`. `gelding` is `true` only when the saved row says so, `false` when the row says the horse is not a gelding, and `null` when sex was not checked. `earningsToTag` and `saleToTag` are the multiples saved from the report. They are not divided again. `followPath` is the saved Stayblz profile link with `promptFollow=1` when that link was stored. This route does not send a notification.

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
