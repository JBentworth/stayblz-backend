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
- `PUT /api/nominations/horses/:horseId/payments/:deadlineId` — `{ "status": "paid" }`. After the deadline (or after the race) this answers **409** like any closed payment, with one exception: a stored `mailed` mark can still become `paid` or `confirmed`. Co-owner approval applies as usual, and accepting that request allows the same change. A save that sends only `status` (none of `paidOn`, `amountCents`, `method`, `reference`, `note`, `proofDocumentId`) keeps the stored payment details. Sending any of those fields replaces all six, so an empty or `null` value clears that field. An approved co-owner request behaves the same way as the save it came from.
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

Only two admin actions publish anything (Stage 1 safety fix, migration `202612250007_nomination_publish_guard.sql`):

- `POST /api/admin/nominations/deadlines/:id/verify` verifies a deadline against its official source and can publish it.
- `POST /api/admin/nominations/races/:id/publish` publishes a race with its own official source, once it has a verified, published deadline.

Generic create and edit, staging promote, and bulk review never publish. The database refuses a published deadline unless it is `verified`, its `source_kind` is `official` or `association_email`, its `source_url` is `https://`, and `last_verified_on` is set, and a published race unless it has the same source, link, and date. Rows published before that migration are left as they are until they are checked again or taken offline.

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

`schedule` groups one row per race deadline. `eligibleHorses` lists each horse with `status` `nominated`, `eligible`, `paid`, or `mailed` (a check is in the mail: not owed, left out of `window=unpaid`, no reminders, never shown as paid), and `count` is that list's length. Week and the month window show the next payment that is still due, today through 7 days and today through 30 days. Unpaid is only horses already nominated and not paid. `month=YYYY-MM` returns every deadline in that calendar month; a date before today has `status` `passed`. Horses with no breed or no foaling year are not suggested; `skipped.unsetBreed` and `skipped.unsetFoalYear` count them. An expected foal that is eligible sets `expectedFoal`, `damName`, and `foalYear` on the row.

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

Steps are `d14`, `d7`, `d2`, `d1`, and `d0`, counted back from `dueOn`. They cover every pointed nomination the account owns or trains, including foals, yearlings, and `{dam} {year} foal`. They stop for `withdrawn`, `ineligible`, and payment `mailed`, `paid`, `confirmed`, or `not_applicable`. When marks, settings, or people can't be read, nothing is sent and the next pass tries again.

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

The same timer sends a row once `remindAt` has passed and `sent_at` is still empty, then sets `sent_at`. A mailed, paid, confirmed, or not-applicable mark skips it.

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

`GET /api/nominations/horses/:horseId/changes` — the horse's pending changes, oldest first, for the lead owner and accepted co-owners. A trainer gets **403** `nomination_access`; anyone with no tie to the horse gets **404**. **200** `{ "changes": [{ "id", "horseId", "raceId", "raceName", "raceYear", "deadlineId", "deadlineLabel", "dueOn", "kind", "subject", "payload", "proposedBy": { "id", "name" }, "mine", "canAccept", "canDecline", "createdAt" }] }`. `mine` is the caller's own proposal (name `You`): it can be withdrawn with decline but not accepted. Accepted and declined changes are not listed.

`POST /api/nominations/horses/:horseId/changes/:changeId/accept` — another owner (lead or a different accepted co-owner). The proposer gets **403** `{ "error": "Another owner needs to accept your change.", "code": "not_your_decision" }`. A trainer gets **403** `nomination_access`. **200** `{ "ok": true, "nomination": {} }` or `{ "ok": true, "payment": {} }`. **409** `answered` if it was already decided. Before accepting, the request is re-checked. If it fails, it is closed (`declined`, with this owner as the decider) and the answer is **409**: `changed_since` (the race or payment was saved after the request was made), `nomination_missing` (a paid mark's nomination is gone), `not_found` (its deadline is no longer listed), or the `paymentBlock` code (the deadline is closed).

A co-owner's `PUT` that would wait for approval keeps one waiting request per horse, race, kind and subject (and deadline for a paid mark). Sending the same request again answers **202** with the one already waiting. A different request from the same person replaces their older one. If another owner's request is already waiting, the answer is **409** `change_waiting`.

`POST /api/nominations/horses/:horseId/changes/:changeId/decline` — another owner, or the proposer withdrawing it. **200** `{ "ok": true }`.

## Admin routes

`/api/admin/nominations` uses the same admin guard as the rest of admin (`requireAuth` and `requireRole("admin")`, including 2-step login when `REQUIRE_STAFF_MFA=true`). A member gets **403**. The flag still 404s the whole tree when it is off.

Admins see drafts, unverified rows, and calendar leads here. Member routes do not.

Every create, update, delete, verify, promote, and correction decision appends `nomination_change_log` (`entity`, `entityId`, `changedBy`, `before`, `after`, `reason`).

### Seed rows and cached lists

The admin lists show every database row as stored. They do not merge duplicate stakes or tracks the way the member Shop does, so a duplicate can be found and fixed, and a deadline is never shown under another race's id.

Races and deadlines from the stakes seed file (`src/data/nominationStakesSeed.json`) are unverified leads. Only staff see them, always as `status: draft`, whatever the file says. They are read-only. `seedOnly: true` marks them in `GET /races`, `GET /deadlines`, and `GET /races/:id`. A deadline is marked by its own id, including a seed deadline shown under a database race that has no deadlines of its own. Edit, delete, publish, unpublish, verify, and adding a deadline to a seed race answer **409** `seed_only`. To publish a seed stake, add it as a database race and verify it from its official source.

Members never get a seed race, a seed deadline, or a value filled from one. That covers the Shop, search, the calendar, race and track pages, schedules, suggestions, and new reminders. So taking a race offline hides it, even when the file has the same race. One exception: a published race with no `eligibility_breed` stored is still listed under the breed in the file, because the Shop always filters by breed. `unsetBreed` in `GET /filters` counts those races too. Store the breed with the publish action (**Set breed…** in the admin screen) to end that. `GET /races` for staff returns up to 1,000 rows.

`seedFilled` lists the columns of a database race or deadline that are shown from the seed file because the row leaves them empty (for example `source_url`, `form_url`, `amount_cents`). Those values are not stored and are not checked, and members don't see them: enter each one from the official form before publishing. The admin publish form does not suggest a seed-filled link as the official link.

After any admin write (every method but `GET` and `HEAD`, whether it succeeds or fails), the API forgets its cached member race list and the remembered `GET /api/nominations/races` and `GET /api/nominations/my-schedule` answers, so a race taken offline stops showing on the next request. This is per API process.

### Races

`GET /api/admin/nominations/races?status=&q=` — at most 200.

`POST /api/admin/nominations/races` creates a draft. Body is the race fields: `name`, `year`, `grade`, `trackId`, `payeeId`, `regionIds`, `distance`, `purseAddedCents`, `purseEstimatedCents`, `trialsText`, `finalsText`, `raceDateStart`, `raceDateEnd`, `eligibilityNote` (at most 200 characters), `formUrl`, `officialPageUrl`, `status`, and the eligibility object. `status` may be `draft` (the default), `archived`, or `cancelled`. `published` is **400** `use_publish_endpoint`. **201** `{ "race": {} }`.

`GET /api/admin/nominations/races/:id` — `{ "race": {}, "deadlines": [] }` including unverified deadlines.

`PATCH /api/admin/nominations/races/:id` — same fields, partial, with the same `status` rule. When the race is published and the edit changes something members rely on, the race goes back to `draft` in the same save and the change log says which fields changed. Those fields are `name`, `year`, `grade`, `trackId`, `payeeId`, `distance`, both purses, `trialsText`, `finalsText`, both race dates, `eligibilityNote`, `formUrl`, `officialPageUrl`, `sourceKind`, `sourceUrl`, and every eligibility field. Publish it again after checking the official source. `seriesKey`, `regionIds`, and `sourceLabel` do not take it offline.

`POST /api/admin/nominations/races/:id/publish`

```json
{ "officialUrl": "https://example.com/stakes", "lastVerifiedOn": "2026-12-01", "sourceLabel": "Los Alamitos", "eligibilityBreed": "quarter_horse" }
```

`eligibilityBreed` is `quarter_horse` or `thoroughbred`, read from the official form, and is stored with this check. It can be left out only when the race already has a breed stored; otherwise **409** `breed_required`. A breed that only the seed file has does not count. Calling this on a published race records a new check, so a missing breed can be added without taking the race offline.

The only way a race is published. Needs the race's own official `https` link and a last-verified day that is not after today (Mountain Time), and at least one deadline on the race that is `verified`, `published`, from an `official` or `association_email` source, with an `https` source link and a last-verified day. Sets `status` `published`, `sourceKind` `official`, `sourceUrl`, `sourceLabel`, `lastVerifiedOn`, `verifiedBy`, and `verifiedAt`, and writes the change log (`reason` `published`). **200** `{ "race": {} }`. **400** for a missing or non-`https` link, or a missing, invalid, or future date. **409** `no_verified_deadline` when no deadline qualifies. **409** `race_cancelled` for a cancelled race. **404** for an unknown race.

`POST /api/admin/nominations/races/:id/unpublish` — `{ "reason": "optional" }`. Sets a published race back to `draft` and writes the change log. Its deadlines keep their verification. **200** `{ "race": {} }`.

`DELETE /api/admin/nominations/races/:id` — **409** `in_use` when a horse nomination points at it. Otherwise **200** `{ "ok": true }`.

### Deadlines

`POST /api/admin/nominations/races/:id/deadlines` — the deadline fields. `sourceKind` may be `official`, `association_email`, `calendar_lead`, `owner_suggested`, or `admin`. New rows start `verification: unverified` and `status: draft`. The body may set `verification` to `unverified` or `disputed`, and `status` to `draft`, `superseded`, or `cancelled`. `verification: verified` or `status: published` is **400** `use_verify_endpoint`. **201** `{ "deadline": {} }`.

`PATCH /api/admin/nominations/deadlines/:id` — same fields and the same `verification` and `status` rule. When a verified or published deadline changes something members rely on, it goes back to `verification: unverified` and `status: draft` in the same save, and the change log says which fields changed. Those fields are `kind`, `label`, `dueOn`, `dueNote`, `deadlineBasis`, `postmarkGraceDays`, `latestPostmarkOn`, `amountCents`, `amountNote`, `condition`, `payeeId`, `payableToOverride`, `howToPay`, `howToPaySourceUrl`, `formUrl`, `appliesTo`, `foalCropYear`, `sourceKind`, and `sourceUrl`. `seq`, `sourceLabel`, `lateOptionNote`, `postmarkGraceNote`, `paySupported`, and `payNote` do not. Setting `verification` to `disputed` also takes a published deadline offline.

When `dueOn` changes, each person's unsent extra reminders on that deadline move by the same number of days. Reminders already sent are not changed, and the record of automatic reminders already sent (`nomination_reminders_sent`) is kept, so a step that was sent for the old date is not sent again for the new one. If moving them fails, the save still stands and the answer is **503** `reminders_not_moved`.

`DELETE /api/admin/nominations/deadlines/:id` — **409** `in_use` when a payment mark points at it.

### `POST /api/admin/nominations/deadlines/:id/verify`

```json
{ "officialUrl": "https://example.com/form", "lastVerifiedOn": "2026-12-01", "sourceLabel": "Los Alamitos", "publish": false }
```

The only way a deadline becomes verified or published. Sets `sourceKind` to `official`, `sourceUrl` to that URL, `lastVerifiedOn`, `verifiedBy` to the admin, `verifiedAt` to now, and `verification` to `verified`. `publish: true` also sets `status` to `published`. The default is `false`, so a check does not show the row to members until it is published. The race itself must be published with `POST /races/:id/publish` before members see it. Each call adds one row to `nomination_deadline_sources` and one to the change log. **200** `{ "deadline": {} }`. **400** when the link is missing or not `https`, or the date is missing, not a real date, or after today (Mountain Time). **404** for an unknown deadline. **409** `deadline_closed` for a `cancelled` or `superseded` deadline. **503** `source_not_saved` when the deadline was verified but its source row was not saved; verify it again.

When `REQUIRE_STAFF_MFA=true`, this and every other admin nominations route needs 2-step login (**403** `mfa_setup_required`), through the shared admin guard.

### Payees and tracks

`GET /api/admin/nominations/payees`

`POST /api/admin/nominations/payees`

`PATCH /api/admin/nominations/payees/:id`

`DELETE /api/admin/nominations/payees/:id` — **409** `in_use` when a race or deadline points at it.

Payee fields: `name`, `payableTo`, `addressLine1`, `addressLine2`, `city`, `state`, `zip`, `phone`, `email`, `acceptedMethods`, `cardFeeNote`, `certifiedRecommended`, `notes` or `howToPay` (the same text, at most 500 characters), `sourceUrl`, `paymentUrl`, `paymentUrlVerified`, `status` (`draft`, `verified`, `retired`).

Setting `status: "verified"` or `paymentUrlVerified: true` needs `officialUrl` (https) and `lastVerifiedOn` (a real day, not in the future), like a deadline. They are stored as `source_url` and `last_verified_on`. Without them the answer is **400**. Sending the same values again on a verified payee needs no new proof. Changing the name, payable-to, address, phone, email, methods, how to pay, payment link, or source without proof takes the verification away: `status` goes to `draft`, `paymentUrlVerified` to false, and the change log says why. Races and deadlines that use the payee stay published, without its payment link. Payees verified before this rule stay verified until they are edited.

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

`POST /api/admin/nominations/staging/:id/promote` — copies factual fields into a **draft** race and deadline, `sourceKind` `calendar_lead`, `verification` `unverified`. It does not publish. A row that was already promoted returns its existing race and deadline instead of making a second copy. Amounts and day counts that are not whole numbers are left empty. **200** `{ "raceId": "uuid", "deadlineId": "uuid" }`. **400** when the row has no race name. **409** `staging_skipped` for a skipped row.

`POST /api/admin/nominations/staging/:id/verify`

```json
{ "officialUrl": "https://example.com/form", "lastVerifiedOn": "2026-12-01", "sourceLabel": "Los Alamitos", "publish": true }
```

Checks the official link and date first; when they are wrong (**400**) nothing is promoted or written. Then promotes the row (or reuses its earlier deadline) and verifies the deadline as `POST /deadlines/:id/verify` does. With `publish: true` the deadline is published, and the race is published through the same checks as `POST /races/:id/publish`, using `officialUrl` (or `raceOfficialUrl` when the race has its own page). A race that is already published stays as it is. **200** `{ "deadline": {}, "raceId": "uuid", "published": true, "publishProblem": null }`. `published` is `true` only when members can now see the race. When the race could not be published, `published` is `false` and `publishProblem` says why; the deadline is still verified.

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

`POST /api/nominations/races/:raceId/kit` — body `{ "horseId", "documentId", "deadlineId", "signaturePng", "facts"? }`. `facts` is what the member typed on Review, with the same keys as the preview's `facts`. A changed value replaces the stored one on this kit only (an empty one leaves it blank); nothing is saved to the horse or the owner, and other keys are ignored. **400** when a changed value is over 90 characters, looks like a Social Security or card number, or has a character the kit can't print. Without `facts`, the stored details are used. `signaturePng` is a base64 PNG, with or without a `data:image/png;base64,` prefix. **201**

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

Stage 1 safety fix: bulk verify is a **review list only**. A real run is refused, because a PDF on file is not proof that a deadline matches its official source. Verify each deadline with `POST /api/admin/nominations/deadlines/:id/verify`, then publish its race with `POST /api/admin/nominations/races/:id/publish`.

`NOMINATIONS_BULK_VERIFY` is on only when the value is exactly `on`. `GET /api/features` includes `nominationsBulkVerify`. While it is off, a signed-in admin gets **404** `route_not_found` from the routes below. A signed-out caller gets **401**. A member gets **403**. The nominations calendar flag still has to be on, or the whole admin nominations router is **404**.

The review lists a draft race as ready when it has a year, no `http://` link on the race, its deadlines, or its documents, at least one PDF, and at least one deadline with a date. Ready means worth checking first. It does not mean verified.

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

`ready` is drafts that pass the review. `attention` is draft races that do not. `unmapped` is every race, draft or published, that still has no track or no state after the backfill from its track.

`POST /api/admin/nominations/verify-bulk`

```json
{ "scope": "all_drafts", "dryRun": true }
```

or `{ "raceIds": ["uuid"], "dryRun": true }`. Send one of `scope` or `raceIds`, and `dryRun` as a boolean. **200**

```json
{
  "dryRun": true,
  "batchId": null,
  "counts": { "races": 1, "deadlines": 2, "documents": 1 },
  "alreadyVerified": { "races": 0, "deadlines": 0, "documents": 0 },
  "ineligible": []
}
```

`dryRun: false` is **409** `bulk_verify_disabled` and changes nothing. The database function `nomination_bulk_verify` raises `bulk_verify_disabled` for a real run too.

### Undo an earlier batch

Batches made before the fix can still be undone, one exact batch at a time.

`GET /api/admin/nominations/verify-batches` — the 50 newest batches:

```json
{
  "batches": [
    {
      "id": "uuid",
      "createdBy": "uuid",
      "scope": "all_drafts",
      "raceIds": [],
      "createdAt": "2026-12-14T18:00:00.000Z",
      "undoneAt": null,
      "undoneBy": null,
      "counts": { "races": 140, "deadlines": 100, "documents": 90 }
    }
  ]
}
```

`POST /api/admin/nominations/unverify-bulk`

```json
{ "batchId": "uuid", "dryRun": true }
```

Both fields are required (**400** otherwise). **404** when the batch does not exist. A row is reverted to its snapshot only when nobody has changed it since that batch: a race or deadline must still be published (and verified, for a deadline) with `verified_at` and `updated_at` equal to the batch time, and a document must still carry the batch time and verifier. Every other row is left alone and listed in `skipped`. Each reverted race and deadline gets a change-log row (`reason` `bulk undo of batch <id>`). Documents have no change-log entity; the batch's `undoneAt` and `undoneBy` record them. **200**

```json
{
  "found": true,
  "dryRun": false,
  "batchId": "uuid",
  "alreadyUndone": false,
  "counts": { "races": 2, "deadlines": 1, "documents": 2 },
  "skipped": [{ "entity": "deadline", "id": "uuid", "reason": "changed since the batch" }]
}
```

`reason` is `changed since the batch` or `no longer exists`. A second real call for the same batch returns `alreadyUndone: true` and zero counts.

Migration `202612230001_nomination_bulk_search.sql` adds `nomination_tracks.slug`, `nomination_races.state`, `verified_at` on races and deadlines, the batch tables, and the indexes. It backfills a race's state from its track when the track's state is a US state. It is applied on production. Migration `202612250007_nomination_publish_guard.sql` makes bulk verify review only, changes undo to take a batch id, and adds the publish guard. It is not applied anywhere yet. See `docs/rollback.md`.

### Before applying 202612250007: read-only checks

These only read. Run them against production before the migration, to see what the guard will treat as published without an official source. The migration changes none of these rows; cleaning them up is a separate decision.

```sql
-- Published deadlines without verification, an official source, an https link, and a last-verified day.
select id, race_id, label, verification, source_kind, source_url, last_verified_on
from public.nomination_deadlines
where status = 'published' and not (
  verification = 'verified' and source_kind in ('official', 'association_email')
  and coalesce(source_url, '') ~ '^https://' and last_verified_on is not null);

-- Published races without an official source, an https link, and a last-verified day.
select id, name, year, source_kind, source_url, last_verified_on
from public.nomination_races
where status = 'published' and not (
  source_kind in ('official', 'association_email')
  and coalesce(source_url, '') ~ '^https://' and last_verified_on is not null);

-- Bulk batches that have not been undone.
select b.id, b.created_at, b.created_by, b.scope, count(r.*) as rows
from public.nomination_verify_batches b
left join public.nomination_verify_batch_rows r on r.batch_id = b.id
where b.undone_at is null
group by b.id order by b.created_at desc;
```

Rows found by the first two queries stay visible to members after the migration. Editing one of them in a way that keeps it published without an official source is **409** `needs_verification`. Verify it again, take it offline, or, when it came from a bulk batch, undo that batch.
