# Public racing

## Entries & results: `GET /api/public/racing/meetings?date=YYYY-MM-DD`

Every published meeting (one track's race day) on a date, each with its races, the entries for each race and, once a
race is official, its results; beside them, under `formfav`, FormFav's US/Canada racing for that New York day (off
unless `FORMFAV_PUBLIC_MEETINGS=on`, see "FormFav" below). No sign-in. Code: `src/routes/publicRacing.ts`; tests: `tests/publicRacing.test.cjs`
(real SQL on an in-memory database) and `tests/security.test.cjs` (public route list, store CORS).

**Query.** `date` is a calendar date, `YYYY-MM-DD`, the track's own date for `meetings` (for `formfav`, the New York
date). It is the only parameter. Without it the answer is for today in UTC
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
racing comes from FormFav: it is returned beside the meetings under `formfav` (below), never mixed into them, and only
when `FORMFAV_PUBLIC_MEETINGS=on`. Feed cards usually have no morning line and no runner comment (the importer drops
bookmaker odds and comments); `postTime` is the track's local clock, with no time zone, and `postTimeUtc` is the same
moment in UTC when the track's time zone is known (below).

**`postTimeUtc`** (each race, right after `postTime`; `postTime` itself is unchanged). The race's local date (the
meeting's `date`) and `postTime` at the track's IANA time zone, as ISO 8601 UTC, e.g. `"2099-06-01T12:40:00.000Z"`.
Daylight saving time comes from the zone's rules. The time zone is known only from the track's `country`, and only for
countries with one zone for all their racing: `GB` Europe/London, `IE` Europe/Dublin, `FR` Europe/Paris, `HK`
Asia/Hong_Kong (`src/lib/raceTime.ts`). Anything else (US, Canada, Australia, Brazil, Mexico, a blank country …) is
never guessed: `postTimeUtc` is `null`. It is also `null` for a blank or malformed `postTime`, and for a clock time
that doesn't exist on that date (skipped when clocks go forward) or happens twice (when they go back), since picking
one would be a guess. A bad time zone can never fail the answer; it gives `null`. To show a race in Mountain Time,
format `postTimeUtc` in `America/Denver`; when it's `null`, show `postTime` as "track time".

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
          "id": "uuid", "number": 1, "postTime": "13:40", "postTimeUtc": "2099-06-01T12:40:00.000Z",
          "name": "Fixture Race 1", "type": "handicap", "grade": null,
          "breed": "thoroughbred", "distance": "7 f", "distanceValue": 7, "distanceUnit": "furlongs", "surface": "turf",
          "condition": "", "purse": 5000, "currency": "GBP", "conditions": "", "sexRestriction": null, "status": "official", "runnerCount": 2,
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
  "fetchedAt": "2099-06-01T12:00:00.000Z",
  "formfav": {
    "status": "ok",
    "updatedAt": "2099-06-01T16:00:00.000Z",
    "dateBasis": "America/New_York",
    "coverage": { "from": "2099-05-03", "to": "2099-06-03" },
    "meetings": [
      {
        "source": "formfav", "track": "Fixture Downs", "slug": "fixture-downs", "country": "us", "code": "gallops",
        "date": "2099-06-01",
        "races": [
          {
            "number": 1, "name": "Maiden Claiming", "raceClass": "MCL", "distance": "1207m",
            "startTime": "2099-06-01T17:50:00Z", "postTimeUtc": "2099-06-01T17:50:00.000Z",
            "status": "final", "abandoned": false, "runnerCount": 3,
            "entries": [
              { "number": 1, "horse": "Scratched Fixture", "jockey": "J. Scratched", "trainer": "T. Trainer", "scratched": true },
              { "number": 2, "horse": "Second Fixture", "jockey": "J. Second", "trainer": "T. Trainer", "scratched": false },
              { "number": 3, "horse": "Third Fixture", "jockey": "J. Third", "trainer": "T. Trainer", "scratched": false },
              { "number": 4, "horse": "Winner Fixture", "jockey": "J. Winner", "trainer": "T. Trainer", "scratched": false }
            ],
            "results": [
              { "position": 1, "number": 4, "horse": "Winner Fixture", "jockey": "J. Winner", "trainer": "T. Trainer" },
              { "position": 2, "number": 2, "horse": "Second Fixture", "jockey": "J. Second", "trainer": "T. Trainer" },
              { "position": 3, "number": 3, "horse": "Third Fixture", "jockey": "J. Third", "trainer": "T. Trainer" }
            ]
          }
        ]
      }
    ]
  }
}
```

(All names are fixtures from `tests/publicRacing.test.cjs`.)

Field notes: `source` is where the card came from (`theracingapi`, or `""` for a card entered by hand; show "Data: The
Racing API" when it's `theracingapi`). `weight` is in pounds; `odds` are the starting price as odds-to-1 (3.5 means 7/2, i.e. decimal 4.5); `earnings`,
`purse` and payout `amount` are in the race's `currency`; `lengths` is lengths behind the winner. `grade`, `post`,
`weight`, `lengths`, `odds` and `earnings` may be `null`.

### FormFav: `formfav`

US and Canadian racing from FormFav, in the same answer, separate from `meetings` (`formFavBlock` in
`src/routes/publicRacing.ts`). It is read only from the background A–Z index (`indexedMeetings` and `indexStatus` in
`src/lib/formFavIndex.ts`), which refreshes every 30 minutes on its own schedule: a request never calls FormFav and
never starts a refresh, so public traffic can't spend the shared FormFav quota.

**Switch.** `FORMFAV_PUBLIC_MEETINGS=on` turns it on (case and spaces ignored). Unset, empty or anything else: off,
`"status": "disabled"`. Off by default because FormFav's Free/Pro/Premium plans are personal and non-commercial;
showing the data publicly (this endpoint is open to the Shopify store) needs FormFav's agreement first.

**`status`**, and `meetings` is `[]` whenever it isn't `"ok"`:

| status | when |
| --- | --- |
| `disabled` | the switch is off |
| `unavailable` | no `FORMFAV_API_KEY`, the index switched off (`FORMFAV_INDEX=off`), the index couldn't read the date (inside its window, last refresh had failures), or anything going wrong while reading it |
| `building` | the index hasn't finished its first refresh since the server started (~1–3 minutes) |
| `ok` | the index has the date, or the date is outside its window (then `meetings` is `[]`) |

`updatedAt` is when the index last finished a refresh (even one where some FormFav reads failed); `coverage` is its
window of New York days (today−29 … today+2). Both are `null` when disabled, and when unavailable for lack of a key,
because the index is switched off, or because reading it failed; they are set for `building`, `ok`, and for
`unavailable` because the date couldn't be read. FormFav trouble never changes `meetings` or the status code: the racing
part answers exactly as without FormFav.

**Date basis.** FormFav meetings are listed by New York day: `?date=` picks the New York date FormFav files them under
(`"dateBasis": "America/New_York"`), not each track's own calendar date. A late race at a western track (after
midnight in New York) is under the next day.

**Meetings and races.** Each meeting: `source` (`"formfav"`), `track`, `slug` (FormFav's track id), `country` (`us` or
`ca`), `code` (`gallops` or `harness`), `date`; sorted by track then code. Each race (by number): `number`, `name`,
`raceClass`, `distance` (as FormFav writes it, e.g. `"1207m"`), `startTime` (FormFav's text, unchanged), `postTimeUtc`,
`status` (FormFav's result status: `pending`, `interim`, `final`, …), `abandoned`, `runnerCount` (not scratched),
`entries` (by program number: `number`, `horse`, `jockey`, `trainer`, `scratched`; scratched runners stay) and
`results`: only when `status` is `final` and the race wasn't abandoned, the finishers by `position` (`position`,
`number`, `horse`, `jockey`, `trainer`); `null` otherwise, including `interim` positions. FormFav records have no
Stayblz ids.

**`postTimeUtc` for FormFav** is FormFav's `startTime` as ISO 8601 UTC, only when it states its own offset (`Z` or
`±hh:mm`): `"2099-06-01T14:20:00-04:00"` → `"2099-06-01T18:20:00.000Z"`. Without an offset, unparseable, or an
impossible date or time: `null`. The meeting's New York basis is never used to guess a track's zone, and there is no
FormFav `postTime` (the track's local clock isn't known).

**Limits of the index.** It holds only what FormFav's results-by-meeting call gives: no weight, barrier, age, sex, sire
or dam, form, odds, predictions, prices or margins (those need one FormFav call per race, which this endpoint never
makes). Only the US and Canada, thoroughbreds (`gallops`) and harness; no greyhounds. Only its ~30-day window. A day
it could read keeps the last good copy if a later refresh fails. After a restart it is `building` until the first
refresh ends.

**Both sources.** A US or Canadian card entered by hand in the racing tables and the same track in FormFav both come
back, each in its own list; they are never matched or merged (names alone aren't a safe match). Inside FormFav, the
index keeps one copy per New York day and code, as it always has.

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
