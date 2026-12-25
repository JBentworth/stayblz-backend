# Reproduction and foaling API

Barn staff only. Send `Authorization` and `X-Stayblz-Stable`. `FEATURE_REPRODUCTION` unset means on; `off` hides the routes. Apply `migrations/202612310001_reproduction.sql` by hand. Until then, staff reads and writes answer `503` `{ code: "schema_pending", migrationPending: true }`.

Public client reports stay closed until staff creates a share. The token is the permission.

## Staff (`/api/workspace/reproduction`)

| Method | Path | Body / query | Response |
| --- | --- | --- | --- |
| GET | `/overview` | | `{ activeMares, maresDueForCheckToday, openSyncedRecips, activeEmbryoTransfers, inFoalCount, foalWatchCount, frozenEmbryosInStorage, upcomingReminders }` |
| GET | `/mares` | | `{ mares: Mare[] }` |
| POST | `/mares` | `{ memberHorseId, role?, reproductiveStatus?, recipStatus?, recipSyncDate?, recipNotes?, notes? }` | `{ mare }` |
| GET | `/mares/:horseId` | | `{ mare, cycles, checks, pregnancy }` |
| PATCH | `/mares/:horseId` | mare fields | `{ mare }` |
| DELETE | `/mares/:horseId` | | `{ ok: true }` archives |
| GET | `/recips` | | `{ recips: Mare[] }` |
| GET | `/cycles` | `?memberHorseId=` | `{ cycles: Cycle[] }` |
| POST | `/cycles` | cycle fields | `{ cycle }` |
| GET/PATCH/DELETE | `/cycles/:id` | | `{ cycle }` / `{ ok: true }` cancels |
| GET/POST | `/embryo-transfers` | ET fields | `{ embryoTransfers }` / `{ embryoTransfer }` |
| GET/PATCH/DELETE | `/embryo-transfers/:id` | | `{ embryoTransfer }` / `{ ok: true }` |
| GET | `/frozen-embryos` | `?status=&ownership=&origin=` | `{ items: FrozenEmbryo[] }` |
| POST | `/frozen-embryos` | frozen embryo fields | `201 { item: FrozenEmbryo }` |
| PATCH | `/frozen-embryos/:id` | frozen embryo fields | `{ item: FrozenEmbryo }` |
| DELETE | `/frozen-embryos/:id` | | `{ ok: true }` |
| POST | `/frozen-embryos/:id/transfer` | `{ recipHorseId, transferDate, notes? }` | `{ item: FrozenEmbryo, transfer: EmbryoTransfer }` |
| GET/POST | `/checks` | check fields | `{ checks }` / `{ check, recommendation }` |
| POST | `/timing-recommendation` | `{ leftFollicleMm?, rightFollicleMm?, follicleMm?, uterineEdemaGrade?, breedingMethod, inductionPreference }` | `{ recommendation }` |
| GET/PATCH/DELETE | `/checks/:id` | | `{ check, media? }` / `{ ok: true }` |
| POST | `/checks/:checkId/media` | raw JPG/PNG/WebP | `{ media }` |
| GET | `/checks/:checkId/media` | | `{ media: Media[] }` |
| GET/DELETE | `/media/:mediaId` | | image bytes / `{ ok: true }` |
| POST | `/ai/analyze-ultrasound` | `{ mediaId? , imageBase64?, mimeType?, mareCheckId?, mareHorseId?, mareContext? }` | `{ analysis }` |
| POST | `/ai/walkthrough` | `{ imageBase64?, mimeType?, message, history?, mareHorseId?, mareContext? }` | `{ spokenReply, extractedFindings }` |
| GET/POST | `/reminders` | reminder fields | `{ reminders }` / `{ reminder }` |
| PATCH | `/reminders/:id` | | `{ reminder }` |
| POST | `/reminders/:id/complete` `/dismiss` | | `{ reminder }` |
| GET | `/billing/presets` | | `{ presets }` |
| POST | `/billing/charge` | owner/manager; `{ memberHorseId, presetId?, description?, unitCents?, checkId?, embryoTransferId?, foalingRecordId?, billingClientId? }` | `{ charge }` |
| GET/POST | `/pregnancies` | | `{ pregnancies }` / `{ pregnancy }` |
| GET/PATCH | `/pregnancies/:id` | | `{ pregnancy, watchLogs, foaling }` |
| GET/POST | `/pregnancies/:id/watch-logs` | | `{ watchLogs }` / `{ watchLog }` |
| POST | `/pregnancies/:id/foal` | foaling fields | `{ foaling }` |
| POST | `/foalings/:id/create-foal` | `{ name? }` | `{ horse, foaling }` |
| GET/POST | `/shares` | `?memberHorseId=`; create body below | `{ shares }` / `{ share, sharePath, emailSent, smsSent }` |
| POST | `/shares/:id/revoke` | | `{ share }` |

## Public

| Method | Path | Response |
| --- | --- | --- |
| GET | `/api/reproduction/share/:token` | `{ report }` client snapshot; increments `viewCount` |
| GET | `/api/reproduction/share/:token/media/:mediaId` | image bytes only if that media id is on the share |

Share create body: `{ memberHorseId, reportType, title?, customNote?, includedCheckIds?, includedMediaIds?, pregnancyId?, foalingRecordId?, billingClientId?, recipientName?, recipientEmail?, recipientPhone?, expiresAt?, sendEmail?, sendSms? }`. Frontend path: `/repro/share/:token`.
