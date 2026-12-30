# Nominations calendar API

Phase 1. The calendar, horse nominations, paid marks, suggestions, schedules, and bell reminders. The calendar has no charge. The fill-and-mail kit and the unused payment hook are separate flags, at the end of this file. Both are off.

The flag is `FEATURE_NOMINATIONS_CALENDAR`. It is on only when the value is exactly `on` after trimming. Unset, empty, `ON`, `off`, or anything else is off. `GET /api/features` includes `nominationsCalendar` (`true` only when the flag is exactly `on`).

A signed-out caller gets **401** `{ "error": "Sign in to continue." }`. The calendar is not public. A signed-in caller gets **404** `{ "error": "Route not found.", "code": "route_not_found" }` on every route below while the flag is off.

## Paths the website calls

These are the paths in the website client. Older aliases (`PUT .../races/:raceId`, `PUT .../deadlines/:deadlineId`, `GET .../horses/:horseId`) still answer.

- `GET /api/nominations/my-schedule?window=week|month|unpaid&month=YYYY-MM&types=deadline,trial,final,stakes` — `week` is today through 7 days ahead, `month` is today through 30 days ahead, and `unpaid` is the next payment on a race the horse is already nominated for and has not paid. A date before today is never due on those three. `month=YYYY-MM` returns that whole calendar month for the calendar, and a date before today has `status: "passed"`. Each deadline is one row per race and day, with `eligibleHorses` (`id`, `name`, `status` of `nominated`, `eligible`, or `paid`) and `count`. `skipped` counts horses left out because breed or foaling year is not set. `types` keeps only those types.
- `GET /api/nominations/horses/:horseId/schedule` — the same item shape, with no window.
- `GET /api/nominations/horses/:horseId/suggestions` — `{ eligible, unclear, fixes }`. `unclear` is the same list as `unknown`. Each race has `raceId`, `raceName`, `trackName`, `year`, `reasons` (strings), and `fixes: [{ horseId, field, label }]`. An in-foal mare also returns `expectedFoal: { expectedFoal, label, damName, foalYear, coveringStallion, eligible, unclear }`.
- `GET /api/nominations/horses/:horseId/nominations` — `{ canEdit, nominations: [{ raceId, raceName, trackName, status, deadlines }] }`.
- `PUT /api/nominations/horses/:horseId/nominations/:raceId` — `{ "status": "nominated" }`.
- `PUT /api/nominations/horses/:horseId/payments/:deadlineId` — `{ "status": "paid" }`.
- `POST /api/nominations/horses/:horseId/payments/:deadlineId/quote` — optional `{ "billingState": "CT" }`. Payees without a Stripe Connect account return the recorded offline channel.
- `GET /api/nominations/regions`, `GET /api/nominations/tracks`, `GET /api/nominations/filters`, `GET /api/nominations/races` (race cards, plus `items` for deadlines and race-day events), `GET /api/nominations/races/:raceId` (deadlines are on `race.deadlines`, published events on `race.events`; `documentCount` is on the race and on each race card), `GET /api/nominations/races/:raceId/timeline`, `GET /api/nominations/races/:raceId/documents`, `GET` and `PUT /api/nominations/reminders`, `GET/POST/DELETE /api/nominations/horses/:horseId/deadlines/:deadlineId/reminders`, `POST /api/nominations/corrections`.
- Admin: `GET/POST /api/admin/nominations/races`, `GET/POST /api/admin/nominations/deadlines` (`raceId` query or body), `GET/POST /api/admin/nominations/payees` (`paymentUrl` is returned to members only when `paymentUrlVerified` is true or the payee `status` is `verified`), `POST /api/admin/nominations/import`, `GET /api/admin/nominations/staging`, `POST /api/admin/nominations/staging/:id/verify` (`publish: true` also publishes the race), `GET/POST /api/admin/nominations/races/:raceId/events`, `PATCH/DELETE /api/admin/nominations/races/:raceId/events/:eventId`, `POST /api/admin/nominations/races/:raceId/events/:eventId/verify`, `POST /api/admin/nominations/races/:raceId/documents`, `DELETE /api/admin/nominations/races/:raceId/documents/:documentId`, `GET /api/admin/nominations/corrections`, `POST /api/admin/nominations/corrections/:id` with `{ "status": "applied" }` or `"declined"`.

Dates are `YYYY-MM-DD`. Money is integer cents. Ids are uuids. A missing database table answers **503** `{ "error": "Nominations are unavailable.", "code": "unavailable" }`.

## Who can see a horse's nominations

Access reuses `horseAccess()` in `src/lib/communityHorses.ts`. A person with no tie to the horse gets **404** `{ "error": "That horse was not found.", "code": "not_found" }`. That includes a stranger, a pending co-owner, and a member who can see the horse's public page but does not own it or hold care access. There is no public "Nominated" chip.

| Person | See nominations and paid marks | Mark nominated or paid |
| --- | --- | --- |
| Lead owner | Yes | Yes, saved at once |
| Accepted co-owner | Yes | Yes. If the horse has `require_approval`, the save waits (see Pending changes) |
| Trainer, active, `edit_records` or `edit_records_and_bill` | Yes | Yes, saved at once |
| Trainer, active, `view` | Yes | **403** `{ "error": "You can look, not change nominations.", "code": "nomination_access" }` |
| Vet or farrier, any access | **403** `nomination_access` | **403** `nomination_access` |
| Anyone else | **404** `not_found` | **404** `not_found` |

An ended or expired care grant is already closed by `horseAccess()`.

Every horse in the person's inventory is included: foals, weanlings, yearlings, racehorses, breeding stock, and an in-foal mare's expected foal. Nothing is limited to racing age.

## What a member is allowed to see

A member sees a race only when `status` is `published` and it has at least one deadline with `verification` `verified` and `status` `published`. Other deadlines on that race are left out. Drafts, unverified rows, and calendar leads are admin-only.

Each race and deadline includes:

```json
{
  "disclaimer": "As published, verify with the track.",
  "provenance": {
    "sourceKind": "official",
    "sourceLabel": "Los Alamitos",
    "sourceUrl": "https://losalamitos.com/Stakes.aspx",
    "lastVerifiedOn": "2026-12-01",
    "line": "Source · Los Alamitos · Last verified 2026-12-01"
  }
}
```

`formUrl` and `officialPageUrl` are the official page, opened by the client. Stayblz does not store or return a form file.

`paySupported` is `false` and `payNote` is `null` unless an admin set them. There is no pay route. A client must not send `feeCents`, `stayblzFeeCents`, `stripePaymentIntentId`, or `stripeChargeId`.

## Eligibility inputs

Suggestions read facts already stored. These routes never ask for a breed, year, sex, sire, dam, state, or in-foal status in the body.

| Fact | Read from | Ignored |
| --- | --- | --- |
| Breed | `owner_horses.breed`. If that is empty, a confirmed catalog hip's `breed` (`TB` or `QH`) | Free text that is not a Quarter Horse or Thoroughbred is a known other breed, not a blank |
| Sex | `owner_horses.sex` (`colt`, `filly`, `mare`, `stallion`, `gelding`, `ridgling`). If empty, the confirmed hip's `sex` when it maps to that list | |
| Foaling year | `owner_horses.foaled_year`. If empty, the year of the confirmed hip's `foaling_date`, else `foaling_year` | There is no foaling day on the horse row |
| Sire, dam | `owner_horses.sire` and `dam`. If empty, the confirmed hip | |
| Foaling state | `owner_horses.state_bred` (`stateBred` on the horse). If that is empty, a confirmed catalog hip's `state_bred` | `owner_horses.location` is not a state |
| In foal and covering stallion | `owner_horses.in_foal_to` (`inFoalTo`). If that is empty, a confirmed catalog hip's `in_foal_to` | |
| Cover date | `owner_horses.cover_date` (`coverDate`, `YYYY-MM-DD`). If that is empty, a confirmed catalog hip's `cover_date` | |

A confirmed hip is `hip_matches.confirmed = true` and `rejected = false` for that `owner_horse_id`. Two confirmed hips that disagree on a fact leave that fact blank. Catalog prose, rules text, and `eligibility_note` are not eligibility rules. `eligibility_note` is a short label an admin typed, shown on the race, and is never parsed.

The horse editor saves these on the member horse, next to sire and dam. Leave a key out and the stored value stays. An empty string clears it.

- `stateBred`: two-letter foaling state, such as `CA`
- `inFoalTo`: covering stallion, up to 80 characters. Set when the mare or filly is in foal
- `coverDate`: `YYYY-MM-DD`. Required before an expected foal can be named

An unborn foal is a schedule and suggestion subject only when the horse's sex is `mare` or `filly`, `inFoalTo` is set, and `coverDate` is set. The horse's own values are used first. A confirmed catalog hip fills a blank. The foal year is the cover date's year plus one (a cover in 2026 is a 2027 foal). The label is `{dam name} {year} foal`, for example `Royal Mare 2027 foal`. The foal's sire is the covering stallion, the dam is the mare, and the breed is the mare's. Sex and foaling state of the unborn foal are unknown. If `in_foal_to` is set and the cover date is not, no foal year is invented.

## Race rules

Admins store these on the race. A blank rule is not a rule.

- `eligibilityBreed`: `quarter_horse` or `thoroughbred`
- `eligibilitySexes`: any of `filly`, `colt`, `mare`, `stallion`, `gelding`, `ridgling`. Empty means no sex rule
- `foalYearMin`, `foalYearMax`: the foal crop
- `ageMin`, `ageMax`: age in the race year (`race.year - foaled year`). Age 0 is a foal of that year
- `stateBred`: a two-letter US state for a state-bred program
- `requiredSire`: the foal or horse must be by this sire (name match)
- `requiresSireNomination`: the sire's own nomination. Stayblz only looks at nominations the viewer can already see. It does not read anyone else's horses. If none of those is a pointed nomination whose horse name matches the sire, the race is `unknown`
- `nominatesUnborn`: the deadline is for a foal that is not born yet

A deadline can set `appliesTo` to `horse` or `foal_crop`, and `foalCropYear`.

A race is **eligible** only when every rule that is set was checked against a fact and passed. A missing fact puts the race in **unknown** with a reason. A fact that fails a rule omits the race. Unknown reasons look like:

```json
{
  "text": "Add foaling state to check eligibility",
  "field": "stateBred",
  "href": "/community/horses/HORSE_ID"
}
```

`field` is `breed`, `sex`, `foaledYear`, `sire`, `dam`, `stateBred`, `inFoal`, `coverDate`, or `sireNomination`. `href` is the horse page. Passing reasons stay in the list too, for example `Foaled 2024 -> 2-year-old race` and `Open deadline in 9 days`. `Open deadline in N days` uses today's date in America/Denver. It does not, by itself, make a race eligible.

A race with no rules set is **unknown**: `Eligibility is not on file for this race.`

## Shared shapes

```json
{
  "id": "uuid",
  "name": "Southern California Derby",
  "year": 2027,
  "grade": "G1",
  "distance": "440y",
  "purseAddedCents": null,
  "purseEstimatedCents": null,
  "trialsText": "",
  "finalsText": "",
  "raceDateStart": null,
  "raceDateEnd": null,
  "eligibilityNote": "",
  "formUrl": "https://example.com/form",
  "officialPageUrl": "https://example.com/stakes",
  "track": { "id": "uuid", "name": "Los Alamitos", "shortName": "LA", "city": "Cypress", "state": "CA", "timezone": "America/Los_Angeles" },
  "regions": [{ "id": "uuid", "slug": "california", "name": "California" }],
  "eligibility": {
    "breed": "quarter_horse",
    "sexes": [],
    "foalYearMin": 2025,
    "foalYearMax": 2025,
    "ageMin": null,
    "ageMax": null,
    "stateBred": null,
    "requiredSire": null,
    "requiresSireNomination": false,
    "nominatesUnborn": false
  },
  "disclaimer": "As published, verify with the track.",
  "provenance": { "sourceKind": "official", "sourceLabel": "", "sourceUrl": "https://example.com/stakes", "lastVerifiedOn": "2026-12-01", "line": "Source · Last verified 2026-12-01" }
}
```

Deadline:

```json
{
  "id": "uuid",
  "seq": 1,
  "kind": "sustaining",
  "label": "Sustaining payment",
  "dueOn": "2026-12-15",
  "dueNote": "",
  "deadlineBasis": "postmark",
  "postmarkGraceDays": 2,
  "postmarkGraceNote": "",
  "latestPostmarkOn": "2026-12-17",
  "amountCents": 25000,
  "amountNote": "",
  "condition": "only_if_nominated",
  "lateOptionNote": "",
  "payableToOverride": "",
  "howToPay": "Check by mail",
  "howToPaySourceUrl": "https://example.com/form",
  "formUrl": "https://example.com/form",
  "appliesTo": "horse",
  "foalCropYear": null,
  "payee": {
    "id": "uuid",
    "name": "LAQHRA",
    "payableTo": "2027 Southern California Derby",
    "addressLine1": "4961 Katella Ave",
    "addressLine2": "",
    "city": "Cypress",
    "state": "CA",
    "zip": "90630",
    "phone": "",
    "acceptedMethods": ["check_mail"]
  },
  "paySupported": false,
  "payNote": null,
  "verification": "verified",
  "status": "published",
  "disclaimer": "As published, verify with the track.",
  "provenance": { "sourceKind": "official", "sourceLabel": "", "sourceUrl": "https://example.com/form", "lastVerifiedOn": "2026-12-01", "line": "Source · Last verified 2026-12-01" }
}
```

`kind` is `original_nomination`, `new_nomination`, `sustaining`, `late_nomination`, `late_payment`, `double_payment`, `double_late`, `supplement`, `entry_fee`, `trial_entry_fee`, or `other`.

`deadlineBasis` is `postmark`, `received`, `postmark_or_walk_in`, or `unknown`.

`condition` is `always`, `only_if_nominated`, `only_if_missed_prior`, `optional`, or `late_only`.

`acceptedMethods` values are `check_mail`, `walk_in`, `card`, `ach`, `online`, `horsemens_account`.

Nomination:

```json
{
  "id": "uuid",
  "horseId": "uuid",
  "raceId": "uuid",
  "subject": "horse",
  "foalYear": null,
  "label": "Royal Mare",
  "status": "nominated",
  "nominatedOn": "2026-12-01",
  "note": "",
  "updatedAt": "2026-12-15T00:00:00.000Z"
}
```

`subject` is `horse` or `expected_foal`. For `expected_foal`, `foalYear` is set and `label` is `{dam name} {year} foal`.

`status` is `nominated`, `considering`, `late_nominated`, `supplemented`, `withdrawn`, or `ineligible`. Pointed means the first four.

Payment mark (what the owner recorded; Stayblz does not check with the track):

```json
{
  "id": "uuid",
  "nominationId": "uuid",
  "deadlineId": "uuid",
  "status": "unpaid",
  "paidOn": null,
  "amountCents": null,
  "feeCents": null,
  "stayblzFeeCents": null,
  "method": null,
  "reference": "",
  "proofDocumentId": null,
  "note": "",
  "stripePaymentIntentId": null,
  "stripeChargeId": null,
  "markedAt": null
}
```

`status` is `unpaid`, `planned`, `mailed`, `paid`, `confirmed`, `not_applicable`, or `unknown`. `method`, when set, is `card`, `ach`, `check`, or `manual`. `feeCents`, `stayblzFeeCents`, and the Stripe ids are always null in this phase.

## Member routes

### `GET /api/nominations/regions`

```json
{ "regions": [{ "id": "uuid", "slug": "california", "name": "California", "sort": 1 }] }
```

Seeded slugs: `california`, `oklahoma`, `texas`, `louisiana`, `arizona-new-mexico`, `minnesota-iowa-indiana`, `wyoming-idaho-utah-pnw`.

### `GET /api/nominations/tracks`

Tracks that have a race the member can see.

```json
{ "tracks": [{ "id": "uuid", "name": "Los Alamitos", "shortName": "LA", "city": "Cypress", "state": "CA", "timezone": "America/Los_Angeles", "officialUrl": "https://losalamitos.com/" }] }
```

### `GET /api/nominations/filters`

States and tracks that have a race the member can see (published, with a verified published deadline), each with a race count. `unmapped` is those races that still have no track or no two-letter state.

`breed` is optional: `quarter_horse` or `thoroughbred`. When it is set, the state and track counts include only that breed. `unsetBreed` is how many visible races have no breed on file, whether or not `breed` is set.

```json
{
  "states": [{ "state": "CA", "name": "California", "count": 4 }],
  "tracks": [{ "id": "uuid", "slug": "los-alamitos", "name": "Los Alamitos", "state": "CA", "count": 4 }],
  "unmapped": [{ "id": "uuid", "name": "Unmapped Stakes", "year": 2026, "missing": ["track", "state"] }],
  "unsetBreed": 1
}
```

### `GET /api/nominations/races`

Query:

- `q` matches the race name, track name, track slug, or state (a code or a name such as `california`).
- `state` is a two-letter code. Repeat it (`state=CA&state=OK`) or send a comma list. A race matches when its state, or its track's state, is one of those codes.
- `track` is a track id or slug. Repeat it the same way.
- `breed` is `quarter_horse` or `thoroughbred`.
- `region` (slug), `month` (`YYYY-MM`), `from`, `to` (`YYYY-MM-DD`) stay as before. A race matches when a visible deadline `dueOn`, or `raceDateStart` / `raceDateEnd`, falls in the range. When more than one filter is set, all of them must match.
- `limit` is 1 to 100, default 50. `offset` is zero or more, default 0.
- `status` is `upcoming`, `past`, or `all`. It is read only when `FEATURE_STAKES_UPCOMING_PAST` is exactly `on`. While that flag is off, `status` is ignored and the list stays mixed.

Only published races with a verified published deadline are returned. Soonest next deadline first, then name. `total` is the match count before the page. `items` is the calendar rows for every match, not only the page, capped at 500. When `month`, `from`, and `to` are all omitted, those rows start at today in Utah (America/Denver) and run forward, so the cap keeps upcoming dates. Sending any of those three keeps that window, including past dates. Which races match does not change: with no window, every visible race still matches. Each race card includes `state` and `track.slug`. `purseCents` is the added purse, or the estimated purse when the added purse is empty, and it is left off when neither is on file. `distance`, `formUrl` (the official form), `age` (`min` and `max`), and `sex` are included only when that fact is on file. Each card also includes `trialsText`, `finalsText`, `eligibilityNote`, `raceDateEnd`, `purseAddedCents`, `purseEstimatedCents`, and `officialPageUrl`. A missing text or link is `null`. Each `deadlines` item keeps `dueOn` and `label`, and also includes `amountCents`, `kind`, and `dueNote`.

```json
{
  "total": 1,
  "limit": 50,
  "offset": 0,
  "races": [
    {
      "id": "uuid",
      "name": "Southern California Derby",
      "year": 2027,
      "grade": "G1",
      "state": "CA",
      "track": { "id": "uuid", "name": "Los Alamitos", "shortName": "LA", "slug": "los-alamitos", "state": "CA" },
      "regions": [{ "slug": "california", "name": "California" }],
      "raceDateStart": null,
      "nextDeadline": { "id": "uuid", "kind": "sustaining", "label": "Sustaining payment", "dueOn": "2026-12-15", "amountCents": 25000 },
      "deadlineCount": 3,
      "disclaimer": "As published, verify with the track.",
      "provenance": { "sourceKind": "official", "sourceLabel": "", "sourceUrl": "https://example.com/stakes", "lastVerifiedOn": "2026-12-01", "line": "Source · Last verified 2026-12-01" }
    }
  ]
}
```

### `GET /api/nominations/races/:raceId`

**404** `not_found` when the member cannot see it.

```json
{ "race": {}, "deadlines": [] }
```

`race` is the shared race shape. `deadlines` are the visible ones, ordered by `seq`.

### Upcoming and past stakes

`FEATURE_STAKES_UPCOMING_PAST` is on only when the value is exactly `on`. `GET /api/features` then reports `stakesUpcomingPast: true`. While the flag is off, race cards, race detail, and hub season stakes keep the earlier shape.

When the flag is on, `GET /api/nominations/races` defaults to `status=upcoming`. `status=past` returns races that already ran, or whose payment windows (including late or supplemental pay) are closed and no future race day remains. `status=all` returns both. Each card adds:

- `statusBucket`: `upcoming` or `past`
- `latePayAvailable`: true when the race has not run and a late, double-late, or supplemental deadline is still open, or a published late-option note remains after the original nomination date
- `nextPaymentDeadline`: the next open payment date, or `null`
- `latePayDeadline`: the next open late or supplemental date, or `null`
- `raceOn`: the final date, else the race date, else the last trial, or `null`
- `result`: on a past card, a stored Stayblz result or `null`

A result is attached only when one stored FormFav history row, Stayblz racing chart, or results-archive chart matches the stakes name, track, and race date window, and that stored chart already has a winner. Two stored races with different winners stay unmatched. Stayblz does not guess a finish and does not request Equibase. `GET /api/nominations/races/:raceId` adds the same fields. Hub track season stakes add them too.

### `GET /api/nominations/horses/:horseId`

Nominations and payment marks for that horse, including an expected-foal nomination. `pendingChanges` is empty for a trainer.

```json
{
  "horse": { "id": "uuid", "name": "Royal Mare", "breed": "Quarter Horse", "sex": "mare", "foaledYear": 2018, "sire": "Dash", "dam": "Queen" },
  "nominations": [
    {
      "id": "uuid",
      "raceId": "uuid",
      "subject": "horse",
      "foalYear": null,
      "label": "Royal Mare",
      "status": "nominated",
      "nominatedOn": "2026-12-01",
      "note": "",
      "race": { "id": "uuid", "name": "Derby", "year": 2027 },
      "payments": []
    }
  ],
  "pendingChanges": []
}
```

### `PUT /api/nominations/horses/:horseId/races/:raceId`

```json
{ "status": "nominated", "nominatedOn": "2026-12-01", "note": "", "subject": "horse" }
```

`subject` defaults to `horse`. `expected_foal` is **409** `{ "error": "This mare has no expected foal on file.", "code": "no_expected_foal" }` unless an expected foal can be built. The server stores that foal year. The client does not send the year.

**200** `{ "nomination": {} }` when it is saved. **202** `{ "pending": true, "change": {} }` when a co-owner must wait. The horse's other owners get a bell alert either way, and not the person who made the change.

### `PUT /api/nominations/horses/:horseId/deadlines/:deadlineId`

The horse must already have a nomination to that deadline's race. Body:

```json
{
  "subject": "horse",
  "status": "mailed",
  "paidOn": "2026-12-14",
  "amountCents": 25000,
  "method": "check",
  "reference": "1042",
  "proofDocumentId": null,
  "note": ""
}
```

`proofDocumentId` must be a document already stored on that horse, or null. **400** `invalid` if the body contains `feeCents`, `stayblzFeeCents`, `stripePaymentIntentId`, or `stripeChargeId`.

**200** `{ "payment": {} }`. **202** when approval is required. **404** when the deadline is not visible or the nomination does not exist.

### `GET /api/nominations/upcoming`

Pointed nominations across every horse this person can see, all ages, plus expected foals. Visible deadlines only. Due dates from today (America/Denver) forward, then undated ones. At most 200.

```json
{
  "deadlines": [
    {
      "date": "2026-12-15",
      "subject": { "kind": "expected_foal", "horseId": "uuid", "name": "Royal Mare", "label": "Royal Mare 2027 foal", "foalYear": 2027 },
      "race": { "id": "uuid", "name": "Futurity", "year": 2027 },
      "nominationStatus": "nominated",
      "deadline": { "id": "uuid", "label": "Original nomination", "kind": "original_nomination", "dueOn": "2026-12-15", "amountCents": 50000 },
      "paymentStatus": "unpaid",
      "amountDueCents": 50000
    }
  ]
}
```

### `GET /api/nominations/horses/:horseId/suggestions`

Published races for this horse. `eligible` and `unknown` are sorted by the next open deadline, undated last. Ineligible races are omitted. `alreadyNominated` is true when a pointed nomination exists for that subject and race.

```json
{
  "horse": { "id": "uuid", "name": "Colt", "foaledYear": 2024 },
  "eligible": [
    {
      "race": { "id": "uuid", "name": "Futurity", "year": 2026 },
      "reasons": [
        { "text": "Foaled 2024 -> 2-year-old race" },
        { "text": "Open deadline in 9 days" }
      ],
      "alreadyNominated": false,
      "nextDeadline": { "id": "uuid", "label": "Sustaining payment", "dueOn": "2026-12-24", "daysUntil": 9 }
    }
  ],
  "unknown": [
    {
      "race": { "id": "uuid", "name": "State Futurity", "year": 2026 },
      "reasons": [
        { "text": "Foaled 2024 -> 2-year-old race" },
        { "text": "Add foaling state to check eligibility", "field": "stateBred", "href": "/community/horses/HORSE_ID" }
      ],
      "alreadyNominated": false,
      "nextDeadline": null
    }
  ],
  "expectedFoal": {
    "label": "Royal Mare 2027 foal",
    "damName": "Royal Mare",
    "foalYear": 2027,
    "coveringStallion": "Dash",
    "eligible": [],
    "unknown": []
  },
  "gaps": []
}
```

`expectedFoal` is `null` when one cannot be built. `gaps` is a short list, not one row per race:

- In-foal name is on file and the cover date is not: `{ "text": "Add a cover date to check the foal crop", "field": "coverDate", "href": "/community/horses/HORSE_ID" }`
- The mare or filly has no in-foal fact: `{ "text": "In-foal status is not on file, so foal-crop races stay off this list", "field": "inFoal", "href": "/community/horses/HORSE_ID" }`

Foal-crop races are judged as the expected foal, not as the mare. A mare foaled in 2018 is not eligible for a 2027 crop.

### `GET /api/nominations/horses/:horseId/schedule`

### `GET /api/nominations/my-schedule`

`my-schedule` is every horse this person can see, all ages, not only racing-age horses.

Each race has `eligibilitySummary`, such as `2-year-olds · Fillies`. A futurity is 2-year-olds in the race year, a derby is 3-year-olds, and an oaks is 3-year-old fillies. A horse with no breed is not matched. A missing foaling year or sex is not matched to races that restrict age or sex. A state-bred race the horse might fit is not called eligible; the reason is `Check state-bred eligibility`. Race cards include `fitsHorseCount` and `fitsYourHorses` for the signed-in member.

`schedule` groups one row per race deadline. `eligibleHorses` lists each horse with `status` `nominated`, `eligible`, or `paid`, and `count` is that list's length. Week and the month window show the next payment that is still due, today through 7 days and today through 30 days. Unpaid is only horses already nominated and not paid. `month=YYYY-MM` returns every deadline in that calendar month; a date before today has `status` `passed`. Horses with no breed or no foaling year are not suggested; `skipped.unsetBreed` and `skipped.unsetFoalYear` count them. An expected foal that is eligible sets `expectedFoal`, `damName`, and `foalYear` on the row.

Open foal-crop deadlines for an expected foal are included even when not pointed yet, with `pointed: false`, at most 40 per mare, soonest first, and only when that foal's suggestion is `eligible` or `unknown`.

```json
{
  "schedule": [
    {
      "date": "2026-12-15",
      "kind": "deadline",
      "pointed": true,
      "subject": { "kind": "expected_foal", "horseId": "uuid", "name": "Royal Mare", "label": "Royal Mare 2027 foal", "foalYear": 2027 },
      "race": { "id": "uuid", "name": "Futurity", "year": 2027, "grade": "", "trackName": "Los Alamitos" },
      "nominationStatus": "nominated",
      "deadline": { "id": "uuid", "label": "Original nomination", "kind": "original_nomination", "dueOn": "2026-12-15", "amountCents": 50000 },
      "paymentStatus": "unpaid",
      "amountDueCents": 50000
    }
  ]
}
```

`kind` `race` has `deadline: null` and uses `raceDateStart`.

### Official copies

`GET /api/nominations/races/:raceId/documents` lists the copies stored for a race a member can already see (published, with a verified published deadline). A draft or unpublished race is **404**. Each document has `id`, `raceId`, `deadlineId`, `title`, `kind` (`nomination_form`, `conditions`, `payment_form`), `sourceUrl`, `fetchedAt`, `verifiedAt`, `contentType`, `byteSize`, a short-lived `url`, and `disclaimer`. The storage path is not returned.

`documentCount` on a race card, a race detail, and a schedule item is the number of those copies.

`POST /api/admin/nominations/races/:raceId/documents` stores one copy. Send JSON `{ "fetchFromUrl", "title", "kind", "deadlineId" }` or the raw PDF or image with `title`, `kind`, and optional `deadlineId` on the query string. `fetchFromUrl` must be an `https` link already saved as a verified official URL on that race or on one of its verified deadlines. The fetch uses `StayblzArchiveBot/1.0` and stops with **403** `{ "code": "robots" }` when the site's robots.txt disallows it or answers 401 or 403. Only PDF, JPEG, PNG, WebP, and GIF, at most 20 MB. A title or file that looks like it contains a Social Security number is **400**. Nothing is written into the form.

`DELETE /api/admin/nominations/races/:raceId/documents/:documentId` removes the row and the file.

### A horse's own copies

`GET /api/nominations/horses/:horseId/nominations/:raceId/documents`

`POST` the same path with the raw file and query `title`, `kind` (`filled_form`, `receipt`, or `check_photo`), and optional `deadlineId`.

`DELETE .../documents/:documentId`

The horse must already be nominated to that race. An owner or a trainer who can mark paid can add a copy. A view-only trainer, a vet, a farrier, or anyone with no tie to the horse gets **403** `nomination_access`. The person who uploaded it, or an owner, can delete it. These files stay private. The response is a short-lived `url`, not a public link.

### Race-day events

A race can carry a `seriesKey` (lowercase letters, numbers, and hyphens). Races that share a key are one series, such as futurity trials and the final. The key is on the race card and on `GET /api/nominations/races/:raceId`.

`GET /api/nominations/races` still returns `races`. It also returns `items`: deadlines and published race-day events, sorted by date. With `month`, `from`, or `to`, `items` uses that window. With none of them, `items` starts at today in Utah and runs forward. The list is capped at 500. Each item has `type`, `date`, `raceId`, `raceName`, `seriesKey`, `trackName`, `id`, `kind`, and `label`. `type` is `deadline`, `trial`, `final`, `stakes`, `consolation`, or `entry_box`. `kind` for an event is the stored value, so a stakes day is `type: "stakes"` and `kind: "stakes_day"`.

`types` is a comma-separated filter on that list and on both schedule routes. Allowed values are `deadline`, `trial`, `final`, `stakes`, `consolation`, `entry_box`, and `race`. An unknown value is **400** `invalid`. The month list stays signed in. It is not a public page.

`GET /api/nominations/races/:raceId/timeline` returns `{ raceId, seriesKey, timeline }`. The timeline is that race's verified published deadlines and published events, in date order. When `seriesKey` is set, it also includes the other published races in the series. A draft race, or a race with no verified published deadline, is **404**. A staged or verified event is not in this list.

Schedule rows for a horse the person has nominated include those published events. `type` is set on every schedule row. An event row has `eventId`, `kind: "event"`, and `paymentStatus: null`.

A race saved with a start date and no trial in its series gets one staged `stakes_day` event on that date. Adding a trial removes that staged row when it has no source link. It is not shown to members until an admin verifies and publishes it.

### Admin events

`GET /api/admin/nominations/races/:raceId/events` lists every status.

`POST` the same path:

```json
{ "kind": "trial", "eventDate": "2027-11-20", "track": "Los Alamitos", "notes": "Trials", "sourceUrl": "https://example.com/trials" }
```

`kind` is `trial`, `final`, `consolation`, `stakes_day`, or `entry_box`. The row starts as `staged`. **201** `{ event }`.

`PATCH /api/admin/nominations/races/:raceId/events/:eventId` changes `kind`, `eventDate`, `track`, `notes`, or `sourceUrl`. It does not publish.

`DELETE` the same path removes the row.

`POST .../events/:eventId/verify` matches deadline verify:

```json
{ "officialUrl": "https://example.com/trials", "lastVerifiedOn": "2026-12-01", "sourceLabel": "Track", "publish": true }
```

`lastVerifiedAt` (an ISO time) can be sent instead of `lastVerifiedOn`. Without `publish`, status becomes `verified`. With `publish: true`, status becomes `published` and members can see it. **200** `{ event, published }`.

### `GET /api/nominations/reminders`

### `PUT /api/nominations/reminders`

```json
{ "enabled": true, "daysBefore": [14, 7, 1], "timezone": "America/Denver", "remindTrainers": false }
```

Automatic reminders may be any of 14, 7, 2, 1, and 0 days before. `0` is the day of the deadline, at 9:00 in the caller's timezone. An account with no row, and a save that leaves `daysBefore` out, keeps `[14, 7, 1]`. A save that sends `daysBefore` stores that subset, largest first. Anything else is **400**. They are on for an account with no row. `enabled: false` turns them off for that person. `timezone` is an IANA name, default `America/Denver`. **200** returns `enabled`, `daysBefore`, `remindTrainers`, and `timezone`. The job sends only the stored leads. Existing rows stay on 14, 7, and 1 until that person saves a new list.

Reminders are bell and Web Push through `notify()` only. No email and no SMS. The timer runs every 15 minutes. It sends once the local time in that person's timezone is 9:00 or later, claims the step before sending, and sends each person, deadline, and offset once. `NOMINATION_REMINDERS=off` stops the timer. The flag being off also sends nothing.

Steps are `d14`, `d7`, and `d1`, counted back from `dueOn`. They cover every pointed nomination the account owns or trains, including foals, yearlings, and `{dam} {year} foal`. They stop for `withdrawn`, `ineligible`, and payment `paid`, `confirmed`, or `not_applicable`.

Published trials and finals use the same on/off switch and the same 9:00 local send. Those steps are 7 days and 1 day before the event, once per person, event, and offset. A paid mark does not stop a trial or final reminder. The horse has to be nominated (pointed).

Who is told: the lead owner and accepted co-owners, when their own switch is on. A trainer with `edit_records` or `edit_records_and_bill` is told when their own switch is on. Vets and farriers are not told.

### Extra reminders

`GET /api/nominations/horses/:horseId/deadlines/:deadlineId/reminders` lists only the caller's rows.

`POST` the same path:

```json
{ "daysBefore": 7, "note": "Mail the check" }
```

or `{ "remindAt": "2026-12-22T16:00:00.000Z", "note": "Mail the check" }`. `daysBefore` is `14`, `7`, or `1`, and the time is 9:00 in the caller's timezone on that day. `note` is optional, at most 200 characters. A person can keep 5 on one deadline (**409** `limit` after that). The deadline must be verified and published.

`DELETE .../reminders/:reminderId` removes one of the caller's rows. A stranger gets **404**. A view-only trainer, vet, or farrier gets **403**.

The same timer sends a row once `remindAt` has passed and `sent_at` is still empty, then sets `sent_at`. A paid, confirmed, or not-applicable mark skips it.

### `POST /api/nominations/corrections`

Any signed-in member. One of `raceId` or `deadlineId` is required.

```json
{ "deadlineId": "uuid", "message": "The sustaining date on the form is December 15.", "suggestedFields": { "dueOn": "2026-12-15" } }
```

`message` is 1 to 500 characters. `suggestedFields` is a small object of factual keys only (`dueOn`, `amountCents`, `label`, `formUrl`, `payableTo`). **201**

```json
{ "correction": { "id": "uuid", "status": "open", "createdAt": "2026-12-15T00:00:00.000Z" } }
```

### Pending changes

When `require_approval` is on, an accepted co-owner's nomination or payment write is stored and not applied.

```json
{
  "pending": true,
  "change": {
    "id": "uuid",
    "horseId": "uuid",
    "raceId": "uuid",
    "deadlineId": null,
    "kind": "nomination",
    "subject": "horse",
    "payload": { "status": "nominated" },
    "createdAt": "2026-12-15T00:00:00.000Z"
  }
}
```

`kind` is `nomination` or `payment`.

`POST /api/nominations/horses/:horseId/changes/:changeId/accept` — another owner (lead or a different accepted co-owner). The proposer gets **403** `{ "error": "Another owner needs to accept your change.", "code": "not_your_decision" }`. A trainer gets **403** `nomination_access`. **200** `{ "ok": true, "nomination": {} }` or `{ "ok": true, "payment": {} }`. **409** `answered` if it was already decided.

`POST /api/nominations/horses/:horseId/changes/:changeId/decline` — another owner, or the proposer withdrawing it. **200** `{ "ok": true }`.

## Admin routes

`/api/admin/nominations` uses the same admin guard as the rest of admin (`requireAuth` and `requireRole("admin")`, including 2-step login when `REQUIRE_STAFF_MFA=true`). A member gets **403**. The flag still 404s the whole tree when it is off.

Admins see drafts, unverified rows, and calendar leads here. Member routes do not.

Every create, update, delete, verify, promote, and correction decision appends `nomination_change_log` (`entity`, `entityId`, `changedBy`, `before`, `after`, `reason`).

### Races

`GET /api/admin/nominations/races?status=&q=` — at most 200.

`POST /api/admin/nominations/races` creates a draft. Body is the race fields: `name`, `year`, `grade`, `trackId`, `payeeId`, `regionIds`, `distance`, `purseAddedCents`, `purseEstimatedCents`, `trialsText`, `finalsText`, `raceDateStart`, `raceDateEnd`, `eligibilityNote` (at most 200 characters), `formUrl`, `officialPageUrl`, `status`, and the eligibility object. **201** `{ "race": {} }`.

`GET /api/admin/nominations/races/:id` — `{ "race": {}, "deadlines": [] }` including unverified deadlines.

`PATCH /api/admin/nominations/races/:id` — same fields, partial.

`DELETE /api/admin/nominations/races/:id` — **409** `in_use` when a horse nomination points at it. Otherwise **200** `{ "ok": true }`.

### Deadlines

`POST /api/admin/nominations/races/:id/deadlines` — the deadline fields. `sourceKind` may be `official`, `association_email`, `calendar_lead`, `owner_suggested`, or `admin`. New rows start `verification: unverified` and `status: draft` unless the body says otherwise. **201** `{ "deadline": {} }`.

`PATCH /api/admin/nominations/deadlines/:id`

`DELETE /api/admin/nominations/deadlines/:id` — **409** `in_use` when a payment mark points at it.

### `POST /api/admin/nominations/deadlines/:id/verify`

```json
{ "officialUrl": "https://example.com/form", "lastVerifiedOn": "2026-12-01", "sourceLabel": "Los Alamitos", "publish": false }
```

Sets `sourceKind` to `official`, `sourceUrl` to that URL, `lastVerifiedOn`, `verifiedBy` to the admin, and `verification` to `verified`. `publish: true` also sets `status` to `published`. The default is `false`, so a check does not show the row to members until it is published. The race itself must be `published` before members see it. **200** `{ "deadline": {} }`. **400** when the URL is not `https`.

### Payees and tracks

`GET /api/admin/nominations/payees`

`POST /api/admin/nominations/payees`

`PATCH /api/admin/nominations/payees/:id`

`DELETE /api/admin/nominations/payees/:id` — **409** `in_use` when a race or deadline points at it.

Payee fields: `name`, `payableTo`, `addressLine1`, `addressLine2`, `city`, `state`, `zip`, `phone`, `email`, `acceptedMethods`, `cardFeeNote`, `certifiedRecommended`, `notes` (at most 500 characters), `sourceUrl`, `status` (`draft`, `verified`, `retired`).

`GET /api/admin/nominations/tracks`

`POST /api/admin/nominations/tracks`

`PATCH /api/admin/nominations/tracks/:id`

Track fields: `name`, `shortName`, `city`, `state`, `timezone`, `officialUrl`.

`DELETE` is not offered for a track that a race uses (**409** `in_use` on `DELETE /api/admin/nominations/tracks/:id`).

### Import and staging

`POST /api/admin/nominations/import`

`Content-Type: text/csv`, or JSON `{ "csv": "...", "sheetTab": "Calendar Deadlines" }`. The body is read only after the admin check. Limit 1 MB. Nothing is published. Rows land in `nomination_import_staging` with `source` treated as a lead.

Columns that are kept: `race_name`, `year`, `grade`, `track_name`, `region_slugs` (pipe-separated slugs), `kind`, `label`, `due_on`, `due_note`, `amount_cents`, `deadline_basis`, `postmark_grace_days`, `latest_postmark_on`, `condition`, `payee_name`, `payable_to`, `address_line1`, `address_line2`, `city`, `state`, `zip`, `phone`, `form_url`, `source_url`, `eligibility_breed`, `foal_year_min`, `foal_year_max`, `age_min`, `age_max`, `state_bred`, `required_sire`, `nominates_unborn`, `applies_to`, `foal_crop_year`, `how_to_pay` (only when 200 characters or fewer).

Columns that are dropped and not stored, in `raw` or `normalized`: `description`, `details`, `rules`, `eligibility`, `notes`, `summary`, `body`. A longer `how_to_pay` is dropped the same way.

**201** `{ "batchId": "uuid", "imported": 12, "droppedColumns": ["description"] }`.

`GET /api/admin/nominations/staging?batch=&state=` — `state` is `new`, `matched`, `conflict`, or `skipped`.

```json
{
  "rows": [
    {
      "id": "uuid",
      "batchId": "uuid",
      "sheetTab": "Calendar Deadlines",
      "rowNumber": 2,
      "raw": {},
      "normalized": {},
      "matchRaceId": null,
      "matchDeadlineId": null,
      "state": "new",
      "note": ""
    }
  ]
}
```

`PATCH /api/admin/nominations/staging/:id` — `state`, `note`, `matchRaceId`, `matchDeadlineId`.

`POST /api/admin/nominations/staging/:id/promote` — copies factual fields into a **draft** race and deadline, `sourceKind` `calendar_lead`, `verification` `unverified`. It does not publish. **200** `{ "raceId": "uuid", "deadlineId": "uuid" }`. **400** when the row has no race name.

`POST /api/admin/nominations/staging/:id/verify`

```json
{ "officialUrl": "https://example.com/form", "lastVerifiedOn": "2026-12-01", "sourceLabel": "Los Alamitos", "publish": true }
```

Verifies the lead against that official URL and records `lastVerifiedOn`. `publish: true` sets the deadline to `published` and sets the race's `status` to `published`, so members can see it without a separate race update. Without `publish`, a new race stays `draft`. **200** `{ "deadline": {}, "raceId": "uuid", "published": true }`.

### Corrections and the change log

`GET /api/admin/nominations/corrections?status=open` — `open`, `applied`, or `declined`.

`POST /api/admin/nominations/corrections/:id/apply` — `{ "reason": "Matched the form." }`. Sets the correction to `applied`. It does not by itself publish a deadline. **200** `{ "correction": {} }`.

`POST /api/admin/nominations/corrections/:id/decline` — `{ "reason": "The form still shows the old date." }`.

`GET /api/admin/nominations/changes?entity=&entityId=` — newest first, at most 100.

```json
{
  "changes": [
    {
      "id": "uuid",
      "entity": "deadline",
      "entityId": "uuid",
      "changedBy": "uuid",
      "changedAt": "2026-12-15T00:00:00.000Z",
      "before": {},
      "after": {},
      "reason": ""
    }
  ]
}
```

`entity` is `race`, `deadline`, `payee`, `track`, `staging`, or `correction`.

## Fill-and-mail kit

`FEATURE_NOMINATION_PAY` is on only when the value is exactly `on`. `GET /api/features` includes `nominationPay`. While it is off, a signed-in caller gets **404** `route_not_found` from the kit and template routes. A signed-out caller gets **401**.

The kit is a PDF the member prints and mails. Stayblz does not send the payment. A signature is a PNG drawing sent with the print request. It is painted on that PDF and is not stored.

Facts that can be filled, from the horse and the member profile: `horseName`, `sire`, `dam`, `foalYear`, `color`, `sex`, `registrationNumber`, `ownerName`, `ownerAddress`, `ownerPhone`, `ownerEmail`. Card numbers, tax ids, and signature fields stay blank. A field map that names one is **400**.

The official form has to be a verified `nomination_form` on a published race. The payee name and mailing address are printed only when that payee's `status` is `verified`. A deadline amount and date are printed only when that deadline's `verification` is `verified`.

`strategy` is `acroform` (fill the PDF's text fields), `overlay` (draw at coordinates an admin set), or `sheet` (the original file plus a typed details page). A file that cannot be filled uses `sheet`.

Who can prepare a kit is the same as who can change a nomination: the lead owner, an accepted co-owner, or a trainer with edit access. A view-only trainer gets **403** `nomination_access`. A vet or farrier gets **403**. Anyone else gets **404**.

`GET /api/nominations/races/:raceId/kit?horseId=&documentId=&deadlineId=`

```json
{
  "facts": { "horseName": "", "sire": "", "dam": "", "foalYear": "", "color": "", "sex": "", "registrationNumber": "", "ownerName": "", "ownerAddress": "", "ownerPhone": "", "ownerEmail": "" },
  "strategy": "sheet",
  "cover": {
    "payableTo": null,
    "addressLines": [],
    "payeeVerified": false,
    "deadlineLabel": null,
    "dueOn": null,
    "amountCents": null,
    "certifiedMail": false,
    "email": null,
    "fax": null
  },
  "blocked": ["cardNumber", "ssn", "taxId", "signature"],
  "document": { "id": "uuid", "title": "Official form" }
}
```

`POST /api/nominations/races/:raceId/kit` — body `{ "horseId", "documentId", "deadlineId", "signaturePng" }`. `signaturePng` is a base64 PNG, with or without a `data:image/png;base64,` prefix. **201**

```json
{
  "filledForm": { "id": "uuid", "strategy": "acroform", "signedAt": "2026-12-16T00:00:00.000Z" },
  "cover": {},
  "pdfBase64": ""
}
```

The PDF is a cover sheet, the form, and the signature drawing. `pdfBase64` is the only copy of that drawing.

Admin, while the kit flag is on:

- `GET /api/admin/nominations/races/:raceId/templates`
- `POST /api/admin/nominations/templates` — `{ "documentId", "strategy", "fieldMap", "mailMethod", "contactEmail", "contactFax" }`
- `PATCH /api/admin/nominations/templates/:id` — the same fields, except `documentId`
- `GET /api/admin/nominations/templates/:id/fields` — `{ "fields": ["HorseName"] }`, the text-field names in that PDF

`fieldMap` is `{ "fields": [{ "key", "acroName", "page", "x", "y", "size" }] }`. `key` is one of the facts above. `mailMethod` is `""`, `mail`, `certified`, `registered`, `email`, or `fax`.

## Payment hook

`NOMINATION_CHECKS` is on only when the value is exactly `on`. `GET /api/features` includes `nominationChecks`. It is off. No payment processor is registered, and these routes do not call one.

`NominationPaymentProvider` (`src/lib/nominationPayProvider.ts`) is the seam a later per-check adapter would implement: `createPayment`, `getStatus`, and `webhook`. The request carries the amount, currency, Stayblz fee, the payee's name and address or email, and an optional PDF. It does not carry a bank account number, a card number, or a tax id. The interface does not assume a monthly platform fee and does not name a vendor.

`POST /api/nominations/filled-forms/:id/payments` — the body is ignored except that a card, tax, or signature key is **400**. The amount is copied from the form's verified deadline. The Stayblz fee is copied from `NOMINATION_CHECK_FEE_CENTS` (integer cents). Unset, empty, or not a number records no fee. About $9 is `900`. The processor's own cost stays empty until an adapter exists. **201**

```json
{
  "payment": {
    "id": "uuid",
    "status": "unstarted",
    "provider": null,
    "providerRef": null,
    "amountCents": 25000,
    "providerCostCents": null,
    "stayblzFeeCents": 900,
    "currency": "usd"
  }
}
```

`status` is `unstarted`, `created`, `pending`, or `canceled`. `GET /api/nominations/payments/:id` returns the same object for someone who can see that horse. `POST /api/nominations/payments/webhook` answers **404** `{ "code": "no_provider" }` while no adapter is connected.

Migration `202612220001_nomination_pay.sql` adds `nomination_form_templates`, `nomination_filled_forms`, `nomination_payments` (`amount_cents`, `provider_cost_cents`, `stayblz_fee_cents`, `currency`), and `nomination_payees.verified_at`. It is applied on production. See `docs/rollback.md`.

## Bulk verify

`NOMINATIONS_BULK_VERIFY` is on only when the value is exactly `on`. `GET /api/features` includes `nominationsBulkVerify`. While it is off, a signed-in admin gets **404** `route_not_found` from the three routes below. A signed-out caller gets **401**. A member gets **403**. The nominations calendar flag still has to be on, or the whole admin nominations router is **404**.

A draft race is eligible when it has a year, no `http://` link on the race, its deadlines, or its documents, at least one PDF, and at least one deadline with a date. Anything else is listed and left unchanged. A deadline with no date is never verified. Running verify again does not create a second batch for rows already verified.

`GET /api/admin/nominations/drafts`

```json
{
  "ready": 140,
  "attention": 21,
  "counts": { "races": 140, "deadlines": 100, "documents": 90 },
  "ineligible": [{ "kind": "race", "id": "uuid", "raceId": "uuid", "name": "Futurity", "reasons": ["missing PDF"] }],
  "unmapped": [{ "id": "uuid", "name": "Futurity", "year": 2026, "missing": ["state"] }]
}
```

`ready` is eligible drafts. `attention` is draft races that are not eligible. `unmapped` is every race, draft or published, that still has no track or no state after the backfill from its track.

`POST /api/admin/nominations/verify-bulk`

```json
{ "scope": "all_drafts", "dryRun": true }
```

or `{ "raceIds": ["uuid"], "dryRun": false }`. Send one of `scope` or `raceIds`, and `dryRun` as a boolean. **200**

```json
{
  "dryRun": false,
  "batchId": "uuid",
  "counts": { "races": 1, "deadlines": 2, "documents": 1 },
  "alreadyVerified": { "races": 0, "deadlines": 0, "documents": 0 },
  "ineligible": []
}
```

A real run sets the race to `published` and records `verified_by` and `verified_at` on the race, its dated draft deadlines, and its PDFs. Deadlines are marked `verified` and `published`. It does not publish an ineligible race. `batchId` is null on a dry run, and when nothing changed.

`POST /api/admin/nominations/unverify-bulk` takes the same body. It reverts the latest bulk run for that same scope, using the snapshot stored with that batch, and does not touch rows that run did not verify. A second call for a run that is already undone returns `alreadyUndone: true` and zero counts.

Migration `202612230001_nomination_bulk_search.sql` adds `nomination_tracks.slug`, `nomination_races.state`, `verified_at` on races and deadlines, the batch tables, and the indexes. It backfills a race's state from its track when the track's state is a US state. It is applied on production. See `docs/rollback.md`.
