# Supreme Q Racing Challenge

Backend module for the nationwide Quarter Horse bonus program.

Migrations `migrations/202612300001_supreme_q_challenge.sql`, `migrations/202612300002_supreme_q_challenge_payments.sql`, and `migrations/202612300003_challenge_ownership_compliance.sql` are additive and are not applied by deploy.

Attorney review packet: `docs/CHALLENGE_LEGAL_REVIEW_CHECKLIST.md`. Live Stripe charges stay off until that review is signed.

## Seed

```bash
npm run challenge:seed -- --pglite
```

## Payments

Stripe **test mode only**. Live keys are refused. If `STRIPE_SECRET_KEY` is missing, `POST /api/challenge/nominate` falls back to the Stage 1 stub and the app still runs.

`POST /api/challenge/webhook` verifies the Stripe signature over the raw body and ignores live events.

## Ownership and payout gates

A related party must have a `verified` ownership/role record before lock-and-disburse will dry-run or send that share. Unverified claimants stay `pending_verification`. Stripe Connect transfers also require W-9 `verified` and Connect `ready`.

## Endpoints

Public: `GET /api/challenge/pool-summary`, `GET /api/challenge/leaderboard`, `GET /api/challenge/slots`, `GET /api/challenge/config`, `GET /api/challenge/horses/:horseId`.

Full-year standings: `period=ytd` or `quarter=2027-YTD` on pool-summary and leaderboard.

`GET /api/challenge/leaderboard` horses and `GET /api/challenge/horses/:horseId` include `ownerName`, `breederName`, `stallionFarmName`, `trainerName`, `jockeyName`, and `earnedPayout`. Names are `null` when no stored record is available. `earnedPayout` is the sum of locked or disbursed Challenge awards for that horse in the requested quarter or YTD period, and defaults to `0`.

Signed in: `POST /api/challenge/nominate`, `GET /api/challenge/payout-ledger`, `GET /api/challenge/nomination-catalog`, `GET /api/challenge/my-barn`, `POST /api/challenge/verifications`, `GET /api/challenge/verifications/mine`.

Admin: `POST /api/challenge/cron/equibase-sync`, `POST /api/challenge/quarter/lock-and-disburse`, `GET /api/challenge/admin/verifications`, `POST /api/challenge/admin/verifications/:id/review`.

The cron sync defaults to Stayblz race results (`source: "stayblz"`). Pass `source: "fixture"` for the Equibase fixture client, or `source: "equibase"` when Equibase credentials exist. Pass `period: "ytd"` or `quarter: "2027-YTD"` without `raceDate` to score the full year; an explicit `raceDate` still scores that one day. Official published `racing_*` cards, FormFav US history, racing horse history, results archive charts, and owner horse records are scored idempotently into `challenge_race_results`.
