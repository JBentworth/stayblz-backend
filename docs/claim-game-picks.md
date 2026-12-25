# Claim Game Top 20 Value Picks

`GET /api/claim-game/picks`

Signed-in Claim Game members only. Same unlock gate as the board. No migration.

Race dates are the stored card dates. "Today" is the America/Denver calendar day (`utahToday`), the same clock the rest of Claim Game already uses.

## Query parameters

| Parameter | Default | Meaning |
| --- | --- | --- |
| `limit` | `20` | 1–20. Unchanged. |
| `window` | omitted = `week` | `today`, `tomorrow`, or `week`. `this-week` / `this_week` also mean `week`. Any other value is `400` `{ error, code: "window_invalid" }`. |
| scout-rule preview fields | saved rules | Unchanged. `allowedSexes`, `blackType`, `maxStarts`, `maxAge`, `minClaimPrice`, `maxClaimPrice`. |

Omitting `window` keeps the current rolling week: today through today+6 when that pool has enough horses, otherwise today through today+13. Existing clients stay compatible. New fields are additive.

`window=today` and `window=tomorrow` return only that racing date. They do not roll forward. Use the summary fields below for empty or holiday cards.

## Response

Existing fields stay: `weekStart`, `weekEnd`, `generatedAt`, `updatedAt`, `count`, `exactMatchCount`, `totalEvaluated`, `emptyReason`, `picks`, `nearMisses`, `rulesSummary`.

`weekStart` / `weekEnd` remain the evaluated 7- or 14-day ranking pool, even when `window=today` or `window=tomorrow`.

Added on the response:

```json
{
  "window": "today",
  "windowStart": "2026-12-25",
  "windowEnd": "2026-12-25",
  "weekStart": "2026-12-25",
  "weekEnd": "2026-12-31",
  "windowDays": 7,
  "poolSize": 186,
  "windowPoolSize": 24,
  "totalEvaluated": 186,
  "evaluatedDates": ["2026-12-25"],
  "nextActiveRacingDate": null,
  "todayPickCount": 8,
  "tomorrowPickCount": 12,
  "weekPickCount": 20,
  "windows": {
    "today": { "start": "2026-12-25", "end": "2026-12-25", "pickCount": 8, "poolSize": 24, "dates": ["2026-12-25"] },
    "tomorrow": { "start": "2026-12-26", "end": "2026-12-26", "pickCount": 12, "poolSize": 31, "dates": ["2026-12-26"] },
    "week": { "start": "2026-12-25", "end": "2026-12-31", "pickCount": 20, "poolSize": 186, "dates": ["2026-12-25", "2026-12-26"] }
  },
  "count": 8,
  "picks": []
}
```

| Field | Meaning |
| --- | --- |
| `window` | The window used for `picks`. |
| `windowStart` / `windowEnd` | Inclusive racing dates for that window. |
| `windowDays` | `7` or `14` for the ranking pool. |
| `poolSize` | Claiming runners in the evaluated 7- or 14-day pool. Relative tiers use this pool, not the top-20 slice. |
| `windowPoolSize` | Claiming runners inside the selected day window. |
| `evaluatedDates` | Racing dates that actually have claiming runners in the selected window. |
| `todayPickCount` / `tomorrowPickCount` / `weekPickCount` | How many picks each tab would return after scout rules and the 20-pick cap. |
| `windows` | Same counts plus `poolSize` and the racing `dates` in each tab. |
| `nextActiveRacingDate` | When today has 0 picks, the next racing date with claiming runners, or `null` if none remain. When today has picks, this is `null`. |

Empty `picks` still uses `emptyReason`. A compiling board stays `"This week's value picks are still being compiled."` A window with no claiming horses stays `"No upcoming claiming horses are in this window."`

## Pick fields added for relative value

Each object in `picks` and `nearMisses` keeps every field it already had, including `pickScore`. Added:

```json
{
  "relativeValueScore": 97,
  "percentile": 97.4,
  "topPercent": 3,
  "valueTier": 5,
  "valueTierLabel": "Rare Standout",
  "valueTierPhrase": "Top 3% of this week's pool"
}
```

| Field | Meaning |
| --- | --- |
| `relativeValueScore` | 1–100. Higher is better. Rounded pool percentile, minimum 1. |
| `percentile` | 0–100, one decimal. Share of the evaluated pool this horse beats, with ties sharing the midrank. |
| `topPercent` | Exact rank from the top, as a percent of `poolSize`. `3` means this horse is in the top 3% of the evaluated pool. |
| `valueTier` | `1`–`5`. |
| `valueTierLabel` | `5` Rare Standout, `4` Strong Value, `3` Solid Value, `2` Playable, `1` Watchlist. |
| `valueTierPhrase` | `Top N% of this week's pool`, or `Top N% of this 14-day pool` after the 14-day fallback. |

Tiers use percentile bands plus a `pickScore` floor, then a pool-size cap. Rare Standout needs a pool of at least 20, top 5%, and a strong score. A pool smaller than 20 cannot produce Rare Standout. A pool smaller than 5 cannot produce Strong Value. A 3-horse holiday card therefore cannot label every horse Rare Standout.

Relative rank always uses the full evaluated 7- or 14-day claiming pool, including when the request asks for `window=today` or `window=tomorrow`.

Each pick also returns the sibling and upside fields documented in `docs/claim-game-value.md`: `hasStakesSibling`, `notableSiblings`, `stakesSiblingSummary`, `raceUpsideScore`, `auctionUpsideScore`, `upsideStrategy`, `upsideStrategyLabel`, and `upsideSummary`. A notable sibling adds 4–8 to `pickScore` before `percentile` and `valueTier` are ranked.
