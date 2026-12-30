# Supreme Q Racing Challenge

Backend module for the nationwide Quarter Horse bonus program.

Migrations `migrations/202612300001_supreme_q_challenge.sql`, `migrations/202612300002_supreme_q_challenge_payments.sql`, `migrations/202612300003_challenge_ownership_compliance.sql`, `migrations/202612300004_challenge_esign_w9.sql`, `migrations/202612300005_challenge_breeds.sql`, and `migrations/202612300006_challenge_waves_swaps_activity.sql` are additive and are not applied by deploy. Apply them by hand with Actions → "Apply Challenge migrations" (`.github/workflows/apply-challenge-migrations.yml`). Default `apply` runs `001` through `006`. `rollback` runs the down files in reverse. Stallion program slots are uncapped. The first 50 stay Founding slots. Until `005` is applied, Challenge reads treat every stallion slot and nomination as Quarter Horse (`QH`). Until `006` is applied, fee reads use the default five-step wave ladder and the activity ticker returns an empty list.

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

Public: `GET /api/challenge/pool-summary`, `GET /api/challenge/leaderboard`, `GET /api/challenge/slots`, `GET /api/challenge/config`, `GET /api/challenge/pricing-quote`, `GET /api/challenge/activity`, `GET /api/challenge/horses/:horseId`.

Stallion program slots are transferable and uncapped. Default wave ladder, all configurable: slots 1–10 Early Founding `$500`, 11–25 Founding Tier 2 `$1,500`, 26–50 Founding Tier 3 `$2,500`, 51–100 Growth `$4,000`, 101+ Open `$5,000`. Mares-bred book size scales that base: 1–24 mares `0.6×`, 25–59 `1.0×`, 60+ `1.4×`. Founding slots lock that enrollment fee as the renewal rate while the slot stays active. `GET /api/challenge/pricing-quote?role=stallion&maresBred=30` returns the next slot price. `GET /api/challenge/config` and `GET /api/challenge/slots` expose the current wave, founding slots remaining out of 50, and the full fee schedule.

`GET /api/challenge/config` includes `supportedBreeds: ["QH", "TB"]` and `divisions: ["2YO_CG", "2YO_F", "3YO_OPEN", "OLDER_3PLUS"]`. Pool summary, leaderboard, and slots accept optional `breed=QH` or `breed=TB` (case-insensitive). Omitted or `ALL` returns both breeds. Leaderboard also accepts `division=ALL`. Every leaderboard horse, nominated horse profile, and stallion slot includes `breed`. Pool summary returns `breed` plus `breeds.QH` / `breeds.TB` counts for `activeHorses` and `stallionSlots`. `POST /api/challenge/nominate` accepts optional `breed` on stallion-slot and offspring writes and defaults to `QH`. Stallion-slot enrollment requires `stallionName`. `equibaseSireId` (or `equibase_sire_id`) is optional: a blank value is matched by name against Stayblz stallion registration and Equibase racing `source_ref`, otherwise stored as `pending:<slug>`.

Full-year standings: `period=ytd` or `quarter=2027-YTD` on pool-summary and leaderboard.

`GET /api/challenge/leaderboard` horses and `GET /api/challenge/horses/:horseId` include `ownerName`, `breederName`, `stallionFarmName`, `trainerName`, `jockeyName`, and `earnedPayout`. Names are `null` when no stored record is available. `earnedPayout` is the sum of locked or disbursed Challenge awards for that horse in the requested quarter or YTD period, and defaults to `0`.

`GET /api/challenge/horses/:horseId` returns the nominated horse profile with `nominated: true`. A horse that is not nominated still answers `404` unless the caller passes `optional=1` or `optional=true`. That optional read answers `200` with `{ nominated: false, horseId, quarter }` so a Stayblz horse profile can check Challenge status without a browser-console 404.

`GET /api/challenge/pool-summary` includes `activeNominatedHorses`, the count of non-lapsed nominated horses in the requested quarter or YTD scope and breed filter. Existing pool-summary fields stay in place.

`GET /api/challenge/nomination-catalog` lists the signed-in owner's horses after dropping placeholder names such as `Pending`, keeping one horse per case-insensitive name, and sorting A–Z.

Signed in: `POST /api/challenge/nominate`, `GET /api/challenge/payout-ledger`, `GET /api/challenge/nomination-catalog`, `GET /api/challenge/my-barn`, `GET /api/challenge/my-slots`, `POST /api/challenge/verifications`, `GET /api/challenge/verifications/mine`, `POST /api/challenge/signatures`, `GET /api/challenge/signatures/me`, `POST /api/challenge/w9`, `GET /api/challenge/w9/me`, `POST /api/challenge/slots/:slotId/swap-stallion`, `POST /api/challenge/slots/:slotId/transfer`.

`GET /api/challenge/my-slots` returns only the signed-in caller's stallion program slots, shaped for `/challenge` and `/challenge/payouts`: `slotId`, `slotNumber`, `stallionName`, `equibaseSireId`, `breed`, `wave`, `lockedRenewalFee`, `maresBred`, `swapsUsed`, `swapsAllowed`, and `status`.

`POST /api/challenge/signatures` and `POST /api/challenge/w9` accept a drawn PNG, JPEG, or SVG up to 1 MB (about 1.5 million data-URL characters) so an iPhone Retina canvas can enroll a stallion. Those two routes read JSON up to 2 MB after sign-in. Other Challenge writes keep the 32 KB body cap. Migration `migrations/202612310007_challenge_drawn_signature_size.sql` raises `challenge_signatures.signature_data` from 64 KB to 1.5 million characters. Deploy does not apply that file.

A slot owner may swap the active stallion once per season. Offspring already nominated to that program slot stay grandfathered. A Founding or active slot owner may transfer the stallion program slot to another Stayblz account; `is_founding_slot` and `locked_renewal_fee` stay with the slot.

The default pool split is 80% Bonus Pool / 20% Admin Reserve. `PATCH /api/challenge/admin/config` can retune `pursePoolSplit` and `adminReserveSplit`; the two values must sum to 100.

Admin: `POST /api/challenge/cron/equibase-sync`, `POST /api/challenge/quarter/lock-and-disburse`, `GET /api/challenge/admin/verifications`, `POST /api/challenge/admin/verifications/:id/review`, `GET /api/challenge/admin/w9`, `POST /api/challenge/admin/w9/:id/review`, `PATCH /api/challenge/admin/config`.

Admin console (Jason Berry only): `GET /api/challenge/admin/overview`, `GET /api/challenge/admin/slots`, `GET /api/challenge/admin/nominations`, `GET /api/challenge/admin/audit-log`, `POST /api/challenge/admin/sync/run`. These routes require a signed-in admin who is also on the Racing Challenge allowlist (`RACING_CHALLENGE_ALLOWED_USER_IDS`, default `fee2bc5f-3d44-4e28-a92f-635c3e97876a`). Everyone else gets `404`. Every console read takes `breed=QH` or `breed=TB` and defaults to `QH`. QH and TB stay separate programs. Ledger cash uses a `breed` column when PR #521 has added one; otherwise the fee is attributed from the related stallion slot or nomination. Migration `migrations/202701070008_challenge_admin_audit_log.sql` adds `challenge_admin_audit_log`. Deploy does not apply it. Config PATCH, W-9 review, ownership review, lock-and-disburse, and sync triggers write an audit row.

The cron sync defaults to Stayblz race results (`source: "stayblz"`). Pass `source: "fixture"` for the Equibase fixture client, or `source: "equibase"` when Equibase credentials exist. Pass `period: "ytd"` or `quarter: "2027-YTD"` without `raceDate` to score the full year; an explicit `raceDate` still scores that one day. Official published `racing_*` cards, FormFav US history, racing horse history, results archive charts, and owner horse records are scored idempotently into `challenge_race_results`.
