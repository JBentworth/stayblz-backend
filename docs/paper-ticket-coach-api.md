# Paper-ticket coaching API

Simulated paper tickets only. Stayblz does not take deposits, hold a wagering wallet, or return links to place a real bet.

Hidden unless `FEATURE_PAPER_TICKET_COACH` is exactly `on`. While the flag is off, every `/api/paper-tickets` route answers **404** `{ "error": "Route not found.", "code": "route_not_found" }` after sign-in. Signed-out callers still get **401**.

`GET /api/features` reports `paperTicketCoach: true` only while the flag is on.

Until migrations `202701040001` and `202701040002` are applied by hand, paper-ticket writes and reads that need the new tables answer **503** `{ "code": "schema_pending" }`. `GET /api/health` stays healthy.

All EV, takeout, overlay, Harville exacta/trifecta, and Kelly figures are computed in `src/lib/paperTicketMath.ts`. A high-reasoning model may explain and structure. It may not invent a missing probability or odds price.

Disclaimer on every coaching payload:

```text
Stayblz paper-ticket coaching is educational and entertainment content only. It is not financial, investment, or gambling advice. Tickets are simulated. Stayblz does not take deposits or provide links to place real bets.
```

## Acknowledgment

Current version: `paper-ticket-ack-2027-01-04`.

A signed-in member must accept this version before race, analyze, coach, ticket, stats, or benchmark routes succeed. Otherwise **403** `{ "code": "ack_required" }`.

`GET /api/paper-tickets/ack`

```json
{
  "ackVersion": "paper-ticket-ack-2027-01-04",
  "ackText": "I understand Stayblz paper-ticket coaching is educational and entertainment content only, not financial, investment, or gambling advice. Tickets are simulated. Stayblz does not accept deposits or send me to a site to place a real bet.",
  "disclaimer": "..."
}
```

`POST /api/paper-tickets/ack` `{ "ackVersion": "paper-ticket-ack-2027-01-04" }` → `{ "ackVersion": "...", "accepted": true }` and opens a paper bankroll of 100000 cents ($1,000.00) if none exists.

## Status

`GET /api/paper-tickets/status`

```json
{
  "enabled": true,
  "schemaPending": false,
  "ackRequired": true,
  "ackVersion": "paper-ticket-ack-2027-01-04",
  "ackText": "...",
  "disclaimer": "...",
  "paperOnly": true,
  "bankroll": null
}
```

## Race snapshot and math

`GET /api/paper-tickets/race?date=YYYY-MM-DD&track=Gulfstream%20Park&race=1&raceCode=gallops&country=us&timezone=America/New_York`

Loads the stored FormFav / Stayblz card: morning line when published, model `winProb` / `placeProb` when the predictions payload has them, tote only when a tote field is actually present. Missing values stay `null`.

`POST /api/paper-tickets/analyze`

```json
{
  "date": "2026-12-29",
  "track": "Gulfstream Park",
  "race": 1,
  "raceCode": "gallops",
  "country": "us",
  "betType": "win",
  "selections": ["4"],
  "toteOdds": { "4": "5-2" },
  "placeOdds": null,
  "comboOdds": null
}
```

`toteOdds` is an optional board snapshot the member typed. Stayblz does not invent tote prices. When every live runner has a readable tote price, tote is preferred over morning line.

Win overlay: model win probability minus the takeout-normalized market probability is at least 0.005. Underlay is the reverse. Takeout defaults: win/place 15.5%, exacta 20%, trifecta 22%, multi-race 20%.

Exacta and trifecta probabilities use Harville from normalized win probabilities. If any live runner lacks a win probability, combo probability is `null`. Combo EV and Kelly stay `null` when combo odds are missing.

Kelly: full Kelly, then `kellyFraction` (default 0.25), then a 5% bankroll cap. If probability or price is missing, `stakeCents` is `null` and `reason` says so.

Rate limit: 20 analyze/race reads per minute per member.

## Coaching

`POST /api/paper-tickets/coach` same body as analyze.

Returns the analyze payload plus:

```json
{
  "coaching": {
    "explanation": "plain English",
    "structure": { "betType": "win", "selections": ["4"], "stakeCents": 2500, "why": "..." },
    "model": "gemini-2.5-pro",
    "promptVersion": "paper-ticket-coach-2027-01-04",
    "usedAi": true,
    "suggestionId": "uuid"
  }
}
```

If no AI key is set, `usedAi` is false and the explanation is the deterministic notes. Daily caps: `PAPER_TICKET_AI_USER_DAILY_CAP` (default 20) and `PAPER_TICKET_AI_GLOBAL_DAILY_CAP` (default 400). Over the cap: **429** `ai_cap`. Rate limit: 8 coach calls per 10 minutes per member.

Every suggestion is logged with model, prompt version, probabilities, odds snapshot, suggested structure, and later graded result, ROI, and Brier calibration.

## Paper tickets

`POST /api/paper-tickets`

```json
{
  "betType": "win",
  "stakeCents": 2000,
  "date": "2026-12-29",
  "track": "Gulfstream Park",
  "race": 1,
  "selections": ["4"],
  "odds": "5-2",
  "suggestionId": "uuid",
  "legs": []
}
```

`betType`: `win` | `place` | `exacta` | `trifecta` | `multi`. Multi-race tickets send `legs`: `[{ "track", "date", "raceNumber", "program", "odds" }]`. Stake is deducted from the simulated bankroll. **201** `{ "ticket": { ... } }`.

`GET /api/paper-tickets` → `{ "tickets": [...], "paperOnly": true }`

`POST /api/paper-tickets/grade` grades open tickets that now have official results. The same grader runs every 10 minutes while the flag is on.

Grading rules:
- Official finish from published Stayblz racing cards, else FormFav entries.
- A scratched selection refunds the paper stake.
- Place hits on first or second. Fewer than five starters after scratches voids the place ticket and refunds the stake.
- Exacta and trifecta need the official order.
- Multi-race hits only when every leg's win selection wins. A refunded or void leg refunds the ticket.
- If the ticket hits and no official payout or stored price exists, ROI stays `null`.

## Stats and benchmarks

`GET /api/paper-tickets/stats` → hit rate, ROI, graded/open counts, `byBetType`, simulated bankroll, current streak.

`GET /api/paper-tickets/benchmarks` → the member's suggestion log. Admins see the platform log. Includes hit rate and mean calibration on graded suggestions.

## Racing Fan persona

Not gated by the paper-ticket flag. Signed-in only.

`GET /api/onboarding/personas` lists Racing Fan first:

```json
{
  "personas": [
    {
      "id": "racing_fan",
      "label": "Racing Fan",
      "racingRole": "racing_fan",
      "ownsHorses": false,
      "needsBarn": false,
      "needsHorseSetup": false,
      "summary": "Follow racing, paper tickets, and results. No barn and no horse setup."
    }
  ]
}
```

`PUT /api/onboarding/persona` `{ "persona": "racing_fan" }` stores the persona and sets `racing_role` to `racing_fan` after migration `202701040002`. Before that migration, **503** `schema_pending`.

`GET /api/onboarding/persona` returns the stored persona.

Dashboard Getting Started for Racing Fan skips "Follow a horse". Checklist steps: profile, alerts, share or invite. No barn setup.

`racing_fan` is also a community role on profile save after the migration. The older `fan` role stays valid.

## Flag and migration

- Flag workflows: "Turn on paper ticket coach", "Turn off paper ticket coach". This change does not run them.
- Migration workflow: "Apply paper ticket coach migration" (`apply` / `rollback`). This change does not run it.
- Rollback SHA and notes: `docs/rollback.md`.
- Proposed Terms wording for owner review: `docs/paper-ticket-coach-tos-draft.md`. Live `TERMS_VERSION` is unchanged.
