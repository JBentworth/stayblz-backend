# Reproduction and foaling API

Barn staff only. Send `Authorization` and `X-Stayblz-Stable`. `FEATURE_REPRODUCTION` unset means on; `off` hides the routes. Apply `migrations/202612310001_reproduction.sql`, then `migrations/202612310006_reproduction_hybrid.sql`, then `migrations/202612310010_repro_alert_recipients.sql`, then `migrations/202701010002_repro_boarding_stays.sql`, then `migrations/202612310011_repro_client_foaling_shares.sql` by hand. Until `202612310001` is applied, staff reads and writes answer `503` `{ code: "schema_pending", migrationPending: true }`. Until `202612310006` is applied, existing mare, cycle, check, transfer, and frozen-embryo routes keep working and return `serviceMode: "in_house"` with `providerName` and `locationName` as `null`. ICSI session routes answer `503` `schema_pending` until that second file is applied. Until `202612310010` is applied, alert-recipient routes answer `503` `schema_pending`, reminder pushes still go to barn memberships, and the daily summary job skips quietly. Until `202701010002` is applied, `/foaling-billing` routes answer `503` `schema_pending`. Until `202612310011` is applied, `/client-shares` and `/shared-foaling-tracker` answer `503` `schema_pending`.

Staff routes live at `/api/workspace/reproduction`. The same handlers are also mounted at `/api/reproduction` for the companion frontend contract. `/transfers` aliases `/embryo-transfers`. `/embryos` aliases `/frozen-embryos`.

Public client reports stay closed until staff creates a share. The token is the permission.

## Staff (`/api/workspace/reproduction`)

| Method | Path | Body / query | Response |
| --- | --- | --- | --- |
| GET | `/overview` | | `{ activeMares, maresDueForCheckToday, openSyncedRecips, activeEmbryoTransfers, inFoalCount, foalWatchCount, frozenEmbryosInStorage, upcomingReminders }` |
| GET | `/mares` | | `{ mares: Mare[] }` with pregnancy/cycle/foaling summary fields |
| POST | `/mares` | `{ memberHorseId, role?, reproductiveStatus?, recipStatus?, recipSyncDate?, recipNotes?, notes?, billingClientId?, serviceMode?, providerName?, locationName? }` | `{ mare }` |
| GET | `/mares/:horseId` | | `{ mare, cycles, checks, pregnancy, foaling, breedDates }` |
| PATCH | `/mares/:horseId` | mare fields plus optional `inFoalTo`/`stallionName`, `stallionId`, `breedDates`, `conceptionDate`, `expectedFoalingDate`, `foalWatchStartDate`, `foaledAt` | `{ mare }` with the same summary fields as `GET /mares` |
| DELETE | `/mares/:horseId` | | `{ ok: true }` archives |
| GET | `/recips` | | `{ recips: Mare[] }` |
| GET | `/cycles` | `?memberHorseId=` | `{ cycles: Cycle[] }` |
| POST | `/cycles` | cycle fields plus optional `serviceMode`, `providerName`, `locationName` | `{ cycle }` |
| GET/PATCH/DELETE | `/cycles/:id` | | `{ cycle }` / `{ ok: true }` cancels |
| GET/POST | `/embryo-transfers` | ET fields plus optional hybrid clinic fields | `{ embryoTransfers }` / `{ embryoTransfer }` |
| GET/PATCH/DELETE | `/embryo-transfers/:id` | | `{ embryoTransfer }` / `{ ok: true }` |
| GET | `/frozen-embryos` | `?status=&ownership=&origin=` | `{ items: FrozenEmbryo[] }` |
| POST | `/frozen-embryos` | frozen embryo fields including `billingClientId` | `201 { item: FrozenEmbryo }` |
| PATCH | `/frozen-embryos/:id` | frozen embryo fields | `{ item: FrozenEmbryo }` |
| DELETE | `/frozen-embryos/:id` | | `{ ok: true }` |
| POST | `/frozen-embryos/:id/transfer` | `{ recipHorseId, transferDate, notes? }` | `{ item: FrozenEmbryo, transfer: EmbryoTransfer }` |
| GET | `/icsi-sessions` | `?ownership=&status=&donorMareId=` | `{ sessions: IcsiSession[] }` |
| POST | `/icsi-sessions` | ICSI session fields | `201 { session }` |
| GET/PATCH/DELETE | `/icsi-sessions/:id` | | `{ session }` / `{ ok: true }` |
| POST | `/icsi-sessions/:id/freeze` | `{ count?, storageFacility?, tank?, canister?, cane?, straw?, grade?, freezeDate?, markSessionFrozen? }` | `201 { session, items }` |
| GET | `/clients` | | `{ clients: [{ id, name, email, phone }] }` barn staff picker |
| GET/POST | `/checks` | check fields plus optional hybrid clinic fields | `{ checks }` / `{ check, recommendation }` |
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
| GET | `/foaling-billing/overview` | owner/manager | `{ stays, charges, presets, canSettle: true }` |
| POST | `/foaling-billing/stays` | owner/manager; `{ memberHorseId, dayRateCents, billingClientId?, arrivedOn?, locationName?, notes?, reproMareId?, settledThrough? }` | `201 { stay }` |
| PATCH | `/foaling-billing/stays/:id` | owner/manager; `{ dayRateCents?, billingClientId?, locationName?, arrivedOn?, notes? }` | `{ stay }` |
| POST | `/foaling-billing/stays/:id/bill-through` | owner/manager; `{ throughDate? }` | `{ billed, days, stay, charge }` |
| POST | `/foaling-billing/stays/:id/settle` | owner/manager; `{ throughDate: "YYYY-MM-DD" \| null, expectedBilledThrough: "YYYY-MM-DD" \| null }` | `{ stay, days }` |
| POST | `/foaling-billing/stays/:id/depart` | owner/manager; `{ departedOn?, billRemaining? }` | `{ billed, days, stay, charge }` |
| POST | `/foaling-billing/services` | owner/manager; `{ memberHorseId, presetId?, category?, description?, label?, amountCents?, unitCents?, quantity?, serviceOn?, billingClientId?, boardingStayId? }` | `201 { charge }` |
| GET | `/foaling-billing/charges` | owner/manager; `?memberHorseId=` | `{ charges }` |
| GET/POST | `/pregnancies` | POST also sets the carrying mare `in_foal` unless she is already `foal_watch`. A second active pregnancy for the same mare, stallion name (case and whitespace insensitive), and conception date answers `409` `{ code: "pregnancy_exists", existingId, pregnancy }`. Optional `Idempotency-Key` returns the first create with `200 { pregnancy, deduplicated: true }`. | `{ pregnancies }` / `{ pregnancy }` |
| GET/PATCH | `/pregnancies/:id` | PATCH accepts `conceptionDate`, `stallionId`, `stallionName`, `breedDates`, `expectedFoalingDate`, `foalWatchStartDate`. Deleted rows are hidden. | `{ pregnancy, watchLogs, foaling }` |
| DELETE | `/pregnancies/:id` | Hidden unless `FEATURE_PREGNANCY_DELETE` is exactly `on`. Mare owner, co-owner, or barn admin. Sets `deleted_at` and `deleted_by`. | `{ pregnancy, deleted: true }` |
| POST | `/pregnancies/:id/restore` | Same flag and permission. Clears `deleted_at`. | `{ pregnancy, restored: true }` |
| GET/POST | `/pregnancies/:id/watch-logs` | | `{ watchLogs }` / `{ watchLog }` |
| POST | `/pregnancies/:id/foal` | foaling fields | `{ foaling }` |
| POST | `/foalings/:id/create-foal` | `{ name? }` | `{ horse, foaling }` |
| GET/POST | `/shares` | `?memberHorseId=`; create body below | `{ shares }` / `{ share, sharePath, emailSent, smsSent }` |
| POST | `/shares/:id/revoke` | | `{ share }` |
| GET | `/alert-recipients` | | `{ recipients }` with display name, email, phone, backup flags, `pushEnabled`, and `pushReady` |
| POST | `/alert-recipients` | owner/manager; `{ userId? , email?, role?, pushReminders?, dailyDm?, dmSenderId?, sendHourLocal?, timezone?, summaryWindowDays?, enabled?, emailBackup?, smsBackup?, backupEmail?, backupPhone? }` | `201 { recipient }` |
| PATCH | `/alert-recipients/:id` | owner/manager; same fields | `{ recipient }` |
| DELETE | `/alert-recipients/:id` | owner/manager | `{ ok: true }` |
| GET | `/alert-deliveries` | | `{ deliveries }` proof of push, DM, email, and SMS attempts |
| POST | `/alert-recipients/:id/test-alert` | owner/manager | `{ push, dm, email, sms }` each `{ ok, status, detail }` |
| POST | `/alert-recipients/:id/test-summary` | owner/manager | `{ ok: true, preview, conversationId }` sends a one-off DM and does not change `lastDailyDmDate` |
| GET | `/client-shares` | | `{ shares }` live Foaling Tracker shares, each with assigned mares and matched Stayblz profile |
| GET | `/client-shares/lookup-members` | `?q=` | `{ members, billingClients, results }` Stayblz members and this stable's billing clients |
| POST | `/client-shares` | `{ clientUserId?, billingClientId?, clientName, clientEmail?, mareIds, includePhotoCheckins?, includeShotReminders?, includeCameraSnapshots?, notifyOnFoalingAlerts?, note?, sendInviteNotice? }` | `201 { share }` or `200` when an active share for that client is updated |
| PATCH | `/client-shares/:id` | toggles, note, `active`, or replacement `mareIds` | `{ share }` |
| DELETE | `/client-shares/:id` | | `{ ok: true, share }` sets `active` false |

Each mare on `GET /mares`, `GET /mares/:horseId`, and `PATCH /mares/:horseId` includes `pregnancyId`, `inFoalTo`, `stallionId`, `breedDates`, `conceptionDate`, `expectedFoalingDate`, `foalWatchStartDate`, and `foaledAt`. Marking a mare `in_foal` or `foal_watch` creates or updates the active pregnancy and stores breed dates on the linked cycle. Expected foaling is conception plus 340 days unless `expectedFoalingDate` is sent. A pregnant or twin check copies the stallion from the linked cycle onto the pregnancy it opens.

`serviceMode` is `in_house` or `outsourced` and defaults to `in_house` on mares, cycles, checks, and transfers. ICSI sessions default to `outsourced`. `providerName` is the clinic, lab, or outside vet. `locationName` is the current physical place, such as `At Ranch` or `At EMS Clinic`.

Barn Office clients for owners and managers stay at `GET /api/workspace/billing/clients`. Barn staff, including members, can list picker clients at `GET /api/workspace/reproduction/clients` without invoice balances. `POST/PATCH /api/inventory` accepts `billingClientId` on `member_horses.inventory`.

Foaling board stays live in `repro_boarding_stays`. Day-rate board and one-off foaling services write `public.billing_charges` (`status: unbilled`). They do not use `barn_day_rates`. `POST .../bill-through` inserts one board charge for the unbilled window and advances `billed_through` in one database step. A second call with no remaining days returns `{ billed: false, days: 0 }`. `POST .../settle` marks board days already paid outside Stayblz by moving `billed_through` and writes no charge, invoice, or payment. Arrival stays unchanged. Each stay includes `settleFloor`, the last day covered by a generated board charge, never later than `billedThrough`, and `null` when `billedThrough` is `null`. Moving paid through forward is allowed. Logged services do not set the floor. `PATCH /api/workspace/billing/charges/:id` refuses changes to a generated board charge's type or date, and refuses a description that would stop the charge being recognized; rate, days, horse, and the rest of the description can change. Removal is still allowed. A deleted board charge drops the floor. Settled dates can move back, or clear with `null`, only down to that floor. `expectedBilledThrough` must match the stay or the settle answers `409`. Checkout of a stay settled past the leave date clamps `billed_through` to departure when those extra days were not charged in Stayblz. Checkout still refuses a leave date before days already charged in Stayblz. Quick service presets are Foaling Fee (`breeding`, $500), Vet Check / Ultrasound (`vet`, $75), Meds / Deslorelin (`vet`, $45), IgG / Foal Bloodwork (`vet`, $125), Farrier / Trim (`farrier`, $60), Plasma / Treatment (`vet`, $250), and Custom Service (`other`).

## Public

| Method | Path | Response |
| --- | --- | --- |
| GET | `/api/reproduction/share/:token` | `{ report }` client snapshot; increments `viewCount` |
| GET | `/api/reproduction/share/:token/media/:mediaId` | image bytes only if that media id is on the share |
| GET | `/api/reproduction/shared-foaling-tracker` | signed-in client; `{ stables }` with only that client's shared mares |
| GET | `/api/reproduction/shared-foaling-tracker/token/:token` | `{ stables }` for one active Foaling Tracker token |

Share create body: `{ memberHorseId, reportType, title?, customNote?, includedCheckIds?, includedMediaIds?, pregnancyId?, foalingRecordId?, billingClientId?, recipientName?, recipientEmail?, recipientPhone?, expiresAt?, sendEmail?, sendSms? }`. Frontend path: `/repro/share/:token`.

Live Foaling Tracker shares are separate from those one-horse report tokens. Apply `migrations/202612310011_repro_client_foaling_shares.sql` by hand. Until then, `/client-shares` and `/shared-foaling-tracker` answer `503` `schema_pending`. Photo check-ins, collar numbers, mare photos, and camera watch state appear when those optional tables and columns exist. Client payloads never include camera `stream_url`, `snapshot_url`, or credentials. Frontend path: `/foaling-tracker/:token`.

A recipient-mare pregnancy needs `donorHorseId` unless a recent embryo transfer already names the donor. Foal-watch, imminent, and foaled alerts go to barn staff, designated foaling contacts, the donor mare owner, a linked Barn Office client user, and client Foaling Tracker shares with `notifyOnFoalingAlerts`. Recording a foaling writes one unbilled Barn Office foaling-fee charge, billed to the donor horse when the carrying mare is a recipient. `GET /api/foal-races` lists race entries and results for horses in My horses or barn inventory, and for foals whose stored dam or sire matches those horses. `FEATURE_FOAL_RACE_UPDATES`, `FEATURE_RECIP_FOALING_ALERTS`, and `FEATURE_FOALING_AUTO_BILLING` stay on unless set to `off`. Migration `202701080003_foaling_feedback.sql` is additive and is not applied by deploy. Apply it by hand with Actions → "Apply foaling feedback migration". Until then, progeny alerts cannot save the new `foal_race` kind, and foaling still records if `auto_billed_at` is missing.

Due `repro_reminders` notify barn memberships and enabled `repro_alert_recipients` with `pushReminders`, deduplicated by user id, using `ref` `repro-reminder:<id>`. Designated recipients also get independent email and SMS backups when those flags are on. A missing push subscription does not block email or SMS. The daily summary job runs every 15 minutes unless `REPRO_REMINDERS=off` or `REPRO_DAILY_SUMMARY=off`. After `sendHourLocal` in the recipient timezone it sends one Stayblz Chat DM per local day when a pregnancy is due within `summaryWindowDays` (including overdue) or a pending reminder is due today or in the next 3 days, then fans out the same independent push, email, and SMS backups. Off-season stables are skipped. Each attempt is written to `repro_alert_deliveries`.
