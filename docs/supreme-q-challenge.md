# Supreme Q Racing Challenge

Backend module for the nationwide Quarter Horse bonus program.

Migrations `migrations/202612300001_supreme_q_challenge.sql` and `migrations/202612300002_supreme_q_challenge_payments.sql` are additive and are not applied by deploy.

## Seed

```bash
npm run challenge:seed -- --pglite
```

## Payments

Stripe **test mode only**. Live keys are refused. If `STRIPE_SECRET_KEY` is missing, `POST /api/challenge/nominate` falls back to the Stage 1 stub and the app still runs.

`POST /api/challenge/webhook` verifies the Stripe signature over the raw body and ignores live events.

## Endpoints

Public: `GET /api/challenge/pool-summary`, `GET /api/challenge/leaderboard`, `GET /api/challenge/slots`, `GET /api/challenge/config`, `GET /api/challenge/horses/:horseId`.

Signed in: `POST /api/challenge/nominate`, `GET /api/challenge/payout-ledger`, `GET /api/challenge/nomination-catalog`, `GET /api/challenge/my-barn`.

Admin: `POST /api/challenge/cron/equibase-sync`, `POST /api/challenge/quarter/lock-and-disburse`.
