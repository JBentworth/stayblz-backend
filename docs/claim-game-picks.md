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

## Pick fields added for relative value and card scoring

Each object in `picks` and `nearMisses` keeps every field it already had, including `pickScore`. Each pick also has `photo`: `{ url, credit, sourceUrl, sourceType, verifiedMatch }` when a stored exact-horse photo is on file, otherwise `null`. `/picks` reads stored photos only. Added:

```json
{
  "relativeValueScore": 97,
  "percentile": 97.4,
  "topPercent": 3,
  "ownBlackType": true,
  "ownStakesWinner": false,
  "ownStakesPlaced": true,
  "damStakesWinner": false,
  "damStakesPlaced": true,
  "ownBlackTypeText": "At 4: 2nd Cardinal S. [G3]",
  "damBlackTypeText": "Dam won a stakes",
  "highestStakesGrade": "G3",
  "stakesGradeRespectLabel": "Grade 3 Placed",
  "sireStudFeeCents": 8000000,
  "sireStudFeeYear": 2027,
  "sireStudFeeLabel": "$80,000",
  "stayblzScore": 72,
  "overallScore": 72,
  "overallGrade": "strong",
  "scoreTrack": "fillies_mares",
  "dataConfidence": "medium",
  "dataCoveragePct": 76,
  "valueTier": 4,
  "valueTierLabel": "Strong",
  "valueTierPhrase": "Stayblz Score 72 · Strong"
}
```

| Field | Meaning |
| --- | --- |
| `relativeValueScore` | 1–100. Higher is better. Rounded pool percentile, minimum 1. Kept for existing clients. |
| `percentile` | 0–100, one decimal. Share of the evaluated pool this horse beats, with ties sharing the midrank. |
| `topPercent` | Exact rank from the top, as a percent of `poolSize`. `3` means this horse is in the top 3% of the evaluated pool. |
| `ownBlackType` / `ownStakesWinner` / `ownStakesPlaced` / `damStakesWinner` / `damStakesPlaced` | Stored black-type flags. Career starts can raise a winner or placed flag that the black-type table missed. Unknown stays `null`. |
| `ownBlackTypeText` / `damBlackTypeText` | Stored black-type lines. |
| `highestStakesGrade` | `G1`, `G2`, `G3`, `Listed`, `Black-Type`, or `null`. |
| `stakesWins` / `stakesPlaced` | Counts by grade: `g1`, `g2`, `g3`, `listed`, `blackType`, `total`. Placings are 2nd or 3rd. |
| `stakesGradeRespectLabel` | Short label such as `Grade 3 Placed` or `Listed Stakes Winner`. |
| `sireStudFeeCents` / `sireStudFeeYear` / `sireStudFeeLabel` / `sireFarm` | Published 2027 fee when `fee_cents > 0`, otherwise 2026. Missing stays `null`. |
| `stayblzScore` | Integer 0–100 Stayblz Score from seven stored factors. Same number as `overallScore`. |
| `overallScore` | Compatibility alias of `stayblzScore`. |
| `overallGrade` | `elite`, `strong`, `solid`, `fair`, or `caution`. |
| `scoreTrack` | `fillies_mares`, `intact_males`, or `geldings`. Unknown sex uses `geldings`. |
| `dataCoveragePct` | Sum of weights of factors that had stored data, 0–100. |
| `dataConfidence` | `high` at 80%+, `medium` at 55–79%, `low` below 55%. Unverified sex lowers this one level. |
| `scoreBreakdown` | Seven factors with `key`, `label`, `weight`, `maxWeight`, `ratio`, `score`, `available`, `displayValue`, and `note`. A missing factor stays in the denominator at the neutral baseline `0.45` and is marked `available: false` with note `Not on file (neutral baseline)`. |
| `factorsAvailableCount` / `factorsTotalCount` | How many of the 7 factors had stored data. |
| `whatsGood` / `whatsNotGood` | Up to 4 data-backed lines each. |
| `commercialValueEstimate` | Rule-based range, or `null` when earnings, age, sex, and a second signal are not all on file. |
| `valueTier` | `1`–`5`. Follows `stayblzScore`, then caps at `3` (`Solid`) when `dataConfidence` is `low`. |
| `valueTierLabel` | `5` Elite, `4` Strong, `3` Solid, `2` Playable, `1` Caution. |
| `valueTierPhrase` | `Stayblz Score N ·` plus the matching label. |

`stayblzScore` is `Math.round(sum(weight × ratio))` across all 7 factors. The denominator is always 100. Missing data uses `0.45` and does not drop the factor. Weights by track: fillies/mares 22/14/16/14/14/10/10; intact males 26/16/16/18/8/8/8; geldings 30/18/12/22/6/4/8 for earnings per start, ITM %, own black type, form/soundness, female family, sire appeal, and sales vs tag.

Tiers: 85–100 Elite, 70–84 Strong, 55–69 Solid, 40–54 Playable, 0–39 Caution. `relativeValueScore`, `percentile`, and `topPercent` still rank the horse against the evaluated 7- or 14-day claiming pool.

After the board matches stored first-dam siblings, `siblingsAvailable` is true and `siblingsNote` names the notable count. A missing stud fee, sale, or unchecked family line still uses the neutral baseline and lowers `dataCoveragePct`.

Each pick also returns the sibling and upside fields documented in `docs/claim-game-value.md`: `hasStakesSibling`, `notableSiblings`, `stakesSiblingSummary`, `raceUpsideScore`, `auctionUpsideScore`, `upsideStrategy`, `upsideStrategyLabel`, and `upsideSummary`. A notable sibling adds 4–8 to `pickScore`, and the Stayblz Score female-family factor uses that same verified sibling count.

Relative rank always uses the full evaluated 7- or 14-day claiming pool, including when the request asks for `window=today` or `window=tomorrow`. Stud fees, career-start stakes grades, and the scored card are loaded in bulk during board build and cached on each pick.
