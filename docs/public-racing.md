# Public racing

## Entries & results: `GET /api/public/racing/meetings?date=YYYY-MM-DD`

Every published meeting (one track's race day) on a date, each with its races, the entries for each race and, once a
race is official, its results. No sign-in. Code: `src/routes/publicRacing.ts`; tests: `tests/publicRacing.test.cjs`
(real SQL on an in-memory database) and `tests/security.test.cjs` (public route list, store CORS).

**Query.** `date` is a calendar date, `YYYY-MM-DD`, the track's own date. Without it the answer is for today in UTC
(same as `GET /api/public/racing/days`). Anything else (another format, an impossible month, the parameter twice)
answers `400 {"error": "Choose a valid date."}`. A day that doesn't exist in a valid month (such as `2099-02-30`)
passes that check and currently answers `503` (the database refuses the date), as `/racing/days` does. There is no
date window: past and future dates both work. A date with no published meetings answers `200` with `"meetings": []`.

**Visibility.** It reuses the SQL behind the racing pages: `racing_days_on(date)` lists the date's published days, then
`racing_day(id, false)` loads each one in full. A day is visible only when it is published and its publish time has
passed (`racing_day_public`); drafts and days scheduled for later never appear, not even as a count. A day unpublished
between the two reads is left out.

**Results.** `results` is `null` until the race's status is `official` (also for `scheduled` and `cancelled` races),
even when an admin has already typed finishing positions in. Entries never carry finishing positions, odds or prize
money; those appear only under `results`. A finisher's `entryId` is the `id` of its entry.

**Order.** Meetings by track name; races by number; entries in card order (runners first, then non-runners, by draw,
then program number with "2" before "10"); finishers by position.

**Errors and limits.** A database problem answers `503 {"error": "Racing data is unavailable. Please try again later."}`.
300 requests a minute per visitor address (`authLimit('racing-meetings', …)`, the same ceiling as the public Stallions
reads), on top of the API-wide limit. Answers are `Cache-Control: no-store`, like the rest of the API.

**Shopify store.** `https://stayblz.com`, `https://www.stayblz.com` and `https://zkk157-ga.myshopify.com`
(`STORE_ORIGINS` in `src/lib/site.ts`) may read this one path from the browser, GET/HEAD only and never with cookies.
`STORE_PATHS` matches `/api/public/racing/meetings` exactly (a trailing `/` is allowed); every other
`/api/public/racing/*` route stays closed to the store. The store origins are not in `FRONTEND_URL`.

**Coverage.** The racing tables hold what The Racing API sends (Great Britain, Ireland, France and Hong Kong) plus
cards entered by hand. The feed has no US or Canadian racing (the plan has no North America add-on). US and Canadian
racing comes from FormFav, which is handled separately (`/api/stayblz-data/formfav`, signed in) and is not included in
this endpoint. The dashboard's Entries & Results page (`/stayblz-data`) keeps using FormFav; it is not powered by this
endpoint. Feed cards usually have no morning line and no runner comment (the importer drops bookmaker odds and comments); `postTime`
is the track's local clock, with no time zone.

**Response** (example, shortened):

```json
{
  "date": "2099-06-01",
  "meetings": [
    {
      "id": "uuid",
      "date": "2099-06-01",
      "track": { "id": "uuid", "code": "ALP", "name": "Alpha Park", "country": "GB", "region": "", "breed": "thoroughbred" },
      "source": "theracingapi",
      "notes": "",
      "races": [
        {
          "id": "uuid", "number": 1, "postTime": "13:40", "name": "Fixture Race 1", "type": "handicap", "grade": null,
          "breed": "thoroughbred", "distance": "7 f", "distanceValue": 7, "distanceUnit": "furlongs", "surface": "turf",
          "condition": "", "purse": 5000, "currency": "GBP", "conditions": "", "status": "official", "runnerCount": 2,
          "entries": [
            {
              "id": "uuid", "program": "1", "post": 1,
              "horse": { "id": "uuid", "name": "Alpha One", "country": "GB", "foaled": null, "sex": "", "color": "",
                         "sire": "Fixture Sire", "dam": "Fixture Dam", "damSire": "", "breeder": "", "breed": "thoroughbred" },
              "jockey": { "id": "uuid", "name": "Jo Fixture" }, "trainer": { "id": "uuid", "name": "Tam Fixture" },
              "owner": { "id": "uuid", "name": "Fixture Partners" }, "weight": 130, "medication": "", "equipment": "",
              "morningLine": "", "scratched": false, "scratchReason": ""
            }
          ],
          "results": {
            "winningTime": "1:26.40",
            "footnotes": "",
            "payouts": [{ "pool": "Win", "combination": "2", "amount": 4.5 }],
            "finishers": [
              { "position": 1, "entryId": "uuid", "program": "2", "horse": { "id": "uuid", "name": "Alpha Two" },
                "lengths": 0, "odds": 3.5, "earnings": 3100, "comment": "" }
            ]
          }
        }
      ]
    }
  ],
  "fetchedAt": "2099-06-01T12:00:00.000Z"
}
```

Field notes: `source` is where the card came from (`theracingapi`, or `""` for a card entered by hand; show "Data: The
Racing API" when it's `theracingapi`). `weight` is in pounds; `odds` are the starting price as odds-to-1 (3.5 means 7/2, i.e. decimal 4.5); `earnings`,
`purse` and payout `amount` are in the race's `currency`; `lengths` is lengths behind the winner. `grade`, `post`,
`weight`, `lengths`, `odds` and `earnings` may be `null`.

## Overview: `GET /api/public/racing-overview`

`GET /api/public/racing-overview` reads only published, non-future records from `site_racing_records`, with a limit of 30 records per section. It never imports the existing mock racing arrays or reads private inventory, tracking, messages, or feed tables. It returns only allowlisted public fields, not raw JSON payloads.

The SQL in `migrations/202611010001_site_racing_records.sql` is a local draft. It has not been applied to a remote database. It contains no seed/sample records and changes no existing tables. Review and explicit authorization are required before remote application. Content entry/publishing UI is outside this landing-design pass.

After database setup, authorized server/admin tooling can store your own records. Drafts and future publications are excluded. Each payload requires a `name` and the fields below:

| kind | Required payload fields in addition to name |
| --- | --- |
| racecards | track, time, race, surface, distance, runners |
| results | track, time, race |
| workouts | track, time, distance |
| horses | starts, wins, figure |
| jockeys, trainers | starts, wins |
| stakes | track, date (ISO date) |
| notes | category, summary, body |

Optional fields are explicitly listed in `src/routes/publicRacing.ts`. Numeric fields must be finite and nonnegative; required malformed records are omitted. Names/metadata are bounded to 500 characters and note bodies to 5000. Numeric rankings and track menus are derived from these records in the client. An empty database returns empty arrays. A missing table or database error returns HTTP 503 with a generic message; no mock fallback is used.

Existing authenticated racing routes remain mock-stage routes and are not used as a public data source. Their replacement and production auth are separate work.
