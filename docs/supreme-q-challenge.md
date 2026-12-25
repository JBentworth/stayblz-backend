# Supreme Q Racing Challenge

Backend module for the nationwide Quarter Horse bonus program.

Migrations `migrations/202612300001_supreme_q_challenge.sql`, `migrations/202612300002_supreme_q_challenge_payments.sql`, `migrations/202612300003_challenge_ownership_compliance.sql`, `migrations/202612300004_challenge_esign_w9.sql`, and `migrations/202612300005_challenge_breeds.sql` are additive and are not applied by deploy. Apply them by hand with Actions → "Apply Challenge migrations" (`.github/workflows/apply-challenge-migrations.yml`). Default `apply` runs `001` through `005`. `rollback` runs the down files in reverse. The stallion enrollment cap is 50. Until `005` is applied, Challenge reads treat every stallion slot and nomination as Quarter Horse (`QH`).

Attorney review packet: `docs/CHALLENGE_LEGAL_REVIEW_CHECKLIST.md`. Live Stripe charges stay off until that review is signed.

## Seed

```bash
npm run challenge:seed -- --pglite
```

## Payments

Stripe **test mode only**. Live keys are refused. If `STRIPE_SECRET_KEY` is missing, `POST /api/challenge/nominate` falls back to the Stage 1 stub and the app still runs.

`POST /api/challenge/webhook` verifies the Stripe signature over the raw body and ignores live events.

## Ownership and payout gates

A related party must have a `verified` ownership/role record before lock-and-disburse will dry-run or send that share. Unverified claimants stay `pending_verification`. Every owner, breeder, stallion owner/farm, trainer, and jockey also needs a `verified` W-9 in `challenge_w9_submissions`; missing or unverified tax forms stay `pending_tax_form`. Stripe Connect transfers also require Connect `ready`. Native Stayblz ESIGN/UETA signatures are stored in `challenge_signatures`.

## Endpoints

Public: `GET /api/challenge/pool-summary`, `GET /api/challenge/leaderboard`, `GET /api/challenge/slots`, `GET /api/challenge/config`, `GET /api/challenge/horses/:horseId`.

`GET /api/challenge/config` includes `supportedBreeds: ["QH", "TB"]` and `divisions: ["2YO_CG", "2YO_F", "3YO_OPEN", "OLDER_3PLUS"]`. Pool summary, leaderboard, and slots accept optional `breed=QH` or `breed=TB` (case-insensitive). Omitted or `ALL` returns both breeds. Leaderboard also accepts `division=ALL`. Every leaderboard horse, nominated horse profile, and stallion slot includes `breed`. Pool summary returns `breed` plus `breeds.QH` / `breeds.TB` counts for `activeHorses` and `stallionSlots`. `POST /api/challenge/nominate` accepts optional `breed` on stallion-slot and offspring writes and defaults to `QH`.

Full-year standings: `period=ytd` or `quarter=2027-YTD` on pool-summary and leaderboard.

`GET /api/challenge/leaderboard` horses and `GET /api/challenge/horses/:horseId` include `ownerName`, `breederName`, `stallionFarmName`, `trainerName`, `jockeyName`, and `earnedPayout`. Names are `null` when no stored record is available. `earnedPayout` is the sum of locked or disbursed Challenge awards for that horse in the requested quarter or YTD period, and defaults to `0`.

`GET /api/challenge/horses/:horseId` returns the nominated horse profile with `nominated: true`. A horse that is not nominated still answers `404` unless the caller passes `optional=1` or `optional=true`. That optional read answers `200` with `{ nominated: false, horseId, quarter }` so a Stayblz horse profile can check Challenge status without a browser-console 404.

Signed in: `POST /api/challenge/nominate`, `GET /api/challenge/payout-ledger`, `GET /api/challenge/nomination-catalog`, `GET /api/challenge/my-barn`, `POST /api/challenge/verifications`, `GET /api/challenge/verifications/mine`, `POST /api/challenge/signatures`, `GET /api/challenge/signatures/me`, `POST /api/challenge/w9`, `GET /api/challenge/w9/me`.

Admin: `POST /api/challenge/cron/equibase-sync`, `POST /api/challenge/quarter/lock-and-disburse`, `GET /api/challenge/admin/verifications`, `POST /api/challenge/admin/verifications/:id/review`, `GET /api/challenge/admin/w9`, `POST /api/challenge/admin/w9/:id/review`.

The cron sync defaults to Stayblz race results (`source: "stayblz"`). Pass `source: "fixture"` for the Equibase fixture client, or `source: "equibase"` when Equibase credentials exist. Pass `period: "ytd"` or `quarter: "2027-YTD"` without `raceDate` to score the full year; an explicit `raceDate` still scores that one day. Official published `racing_*` cards, FormFav US history, racing horse history, results archive charts, and owner horse records are scored idempotently into `challenge_race_results`.
