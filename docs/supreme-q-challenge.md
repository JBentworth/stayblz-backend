# Supreme Q Racing Challenge (Stage 1)

Backend module for the nationwide Quarter Horse bonus program. Stage 1 adds the schema, point engine, seed data, and read APIs. Stripe, e-sign, Equibase sync, and disbursement stay stubs.

Migration `migrations/202612300001_supreme_q_challenge.sql` is additive and is not applied by deploy.

## Tables

Spec names map onto `challenge_*` so they do not collide with the nominations calendar or stallion directory.

| Spec | Stayblz |
| --- | --- |
| `challenge_config` | `challenge_config` |
| `stallion_slots` | `challenge_stallion_slots` |
| `nominations` | `challenge_nominations` |
| `race_results_points` | `challenge_race_results` |
| `quarterly_payouts` | `challenge_quarterly_payouts` |

Users are `accounts`. Horses are `owner_horses`. Fees, splits, `max_stallion_slots` (default 60), point values, class multipliers, field-bonus cap, and Top-10 weights live on `challenge_config`.

## Seed

```bash
npm run challenge:seed -- --pglite
```

With a real project, set `SUPABASE_URL` and `SUPABASE_SECRET_KEY`, apply the migration, then `npm run challenge:seed`.

## Endpoints

`GET /api/challenge/pool-summary` and `GET /api/challenge/leaderboard?quarter=2027-Q1&division=2YO_CG` are public reads. They return pool totals and standings only.

`POST /api/challenge/nominate` needs sign-in and returns placeholder payment and e-sign ids.

`POST /api/challenge/cron/equibase-sync` and `POST /api/challenge/quarter/lock-and-disburse` are admin Stage 4 stubs (`501`).
