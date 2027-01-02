# Race-card form from Stayblz's stored finishes

Built on #619. Empty runner form is filled from stored finals. FormFav `/form` is still called when no stored card has that race. No migration. To roll back this step, keep #619 and drop `cursor/own-race-form-70d9`. Merge after #619.

# Race-card results from Stayblz's stored finish

Pre-merge `main` is `30bc2dda` after #614. Opening a race card reads an official finish from `results_archive_races` or a stored FormFav results body before FormFav `/results`. `GET /api/status` reports in-process `formfavUsage`. No new migration. The results-archive read needs `results_archive_races`; a missing table is an empty answer. `202612120001_formfav_archive.sql` and `202612270002_formfav_archive.sql` are still required for stored FormFav bodies. To roll back, redeploy `30bc2dda`.

# Barn Watch cast tokens

Before merge, main was `41d9f74f624ca824ac6d985ad657a6d2059d191f`. After a squash-merge, git revert removes `POST .../cast-token`. The 10-minute playback token and HLS `?t=` auth stay. No schema or production data change.

Rollback SHA: `41d9f74f624ca824ac6d985ad657a6d2059d191f`.

# Claim Game cold snapshot and filtered board budget

Pre-merge `main` is `a25f10ea`. Cold `/board` and `/picks` serve the persisted snapshot. Filtered board reads fall back to an in-memory filter of that snapshot within 2.5s. Track-trainer failures return an empty flagged list instead of 503. Claim Game stays free. No migration.

To roll this back, revert the squash-merge, or deploy `a25f10ea`. Rollback SHA: `a25f10ea`.

# AI Fill registration number and name-only lookup

Pre-merge `main` is `2c3b9add`. Stored AI Fill now maps registration numbers from `owner_horses`, registry evidence, care claims, registry filing prefill, and sale hips. A stored match missing a number asks the live provider for that field only. Registered lookup accepts a name with no sire. No migration.

To roll this back, revert the squash-merge, or deploy `2c3b9add`. Rollback SHA: `2c3b9add`.

# AI Fill live lookup unavailable

Pre-merge `main` is `0b58b790`. Gemini and xAI 401/402/403, 429, 5xx, and timeouts are classified on AI Fill and lookup-public. Stored Stayblz records still fill when live lookup is down. A miss with no stored data returns `code: "live_lookup_unavailable"`. Health probe 402 is `payment_required`. No migration.

To roll this back, revert the squash-merge, or deploy `0b58b790`. Rollback SHA: `0b58b790`.

# AI Fill stored records and provider health

Pre-merge `main` is `2e8685df`. Stored AI Fill and lookup-public matching now reads the signed-in member's own horses, community-visible horses, and registry evidence before Gemini or xAI. `GET /api/horses/ai-fill/health` reports provider status to an admin or `HORSE_AI_FILL_HEALTH_TOKEN`. No migration.

To roll this back, revert the squash-merge, or deploy `2e8685df`. Rollback SHA: `2e8685df`.

# Claim Game Jan 1 live QA

Pre-merge `main` is `012edfa0c8fb655a95b53dc4fea46092b68a7a8e`. Board, picks, and watchlist reads serve the last snapshot within a short budget. Catalog sales, comps status, watch-outs, and first-dam labels are formatted at the API. Claim Game stays free. No migration. To roll back, redeploy `012edfa0c8fb655a95b53dc4fea46092b68a7a8e`.

# Add Horse AI Fill regression fallback

Pre-merge `main` is `d597fda9`. `POST /api/horses/ai-fill` falls back to stored public records and xAI when Gemini fails, times out, or returns no verified profile. Transient failures stay `code: "unavailable"` and are not reported as a true no-match. `POST /api/horses/lookup-public` uses bounded per-provider timeouts, does not cache a transient miss, accepts close sire spellings, and can return a registration number. Saving a community horse persists `registrationNumber`. Live golden checks need `AI_FILL_SMOKE_TOKEN` or `AI_FILL_SMOKE_EMAIL` and `AI_FILL_SMOKE_PASSWORD`. No migration.

To roll this back, revert the squash-merge, or deploy `d597fda9`. Rollback SHA: `d597fda9`.

# Barn Office paid30 net

Pre-merge `main` is `7a68cd2`. Overview `paid30` is the last-30-day barn net after fees. No migration. To roll back the API, redeploy `7a68cd2`.

# Barn Watch alert feedback

Pre-merge `main` is `26a6cffd231d45396592c7fb96d3d6f79783c824` after #606. Alert history returns event time, timezone, severity, and snapshot path. Feedback is stored with reason. Device tuning never changes critical or safety types. Migration `migrations/202701090010_barn_watch_feedback.sql` is additive. Pair: `migrations/202701090010_barn_watch_feedback.down.sql`. Deploy does not apply it. Merging `db/apply-requests/202701090010_barn_watch_feedback.apply` runs Apply migration. To roll back the API, redeploy `26a6cffd231d45396592c7fb96d3d6f79783c824`. Run the down file only after this API is no longer deployed.

# Backend QA SB-033 through SB-094

Pre-merge `main` is `28b818ff`. Nomination counts, race-watch records, history starts, Stayblz Data meetings, deadline dedupe, status freshness, breed, racing age, briefing records, and payment amount labels are on `cursor/qa-backend-sb033-094-5353`. Migration `migrations/202701090007_qa_read_indexes.sql` is additive and is not applied by deploy. Pair: `migrations/202701090007_qa_read_indexes.down.sql`. The apply request is a separate PR and needs Jason's OK. To roll back the API, redeploy `28b818ff`. Run the down file only after this API is no longer deployed.

# QA audit SB-065/066/068/070/075

Pre-merge `main` is `846125b24aec2e644bfb61cd618d850361e428cf` after #574. Stallions list, Claim Game picks, nomination dates/breed, and status probes are on `cursor/qa-audit-sb065-075-8b5f`. No migration. To roll back, redeploy `846125b24aec2e644bfb61cd618d850361e428cf`.

# Barn split rules

Pre-merge bill check is on `main` after #571. Split rules and dated share changes are on `cursor/barn-split-rules-fd67`. To roll back, revert the squash-merge. If `202701090002_barn_split_rules.sql` was applied, run `migrations/202701090002_barn_split_rules.down.sql`. Actions → "Apply barn split rules migration" applies the up file after deploy.

# Bill check

Pre-merge `main` is `f4ea62f51ace5ddb5f2857014066fa8cfb43f5ab`. The pre-bill check is on `cursor/barn-bill-check-fd67`. No migration. To roll back, revert the squash-merge.

# Owner Anna pay and race recap

Pre-merge `main` is `855f980a0401cf9ae283000bf1a61e16c78f13dc`. Owner Anna pay links and race-recap owner notices are on `cursor/owner-anna-pay-recap-fd67`. No migration. To roll back, revert the squash-merge.

# Horse watch groups

Pre-merge `main` is `238b0820a6d2a9d9a5f6d608d798cf01ac96f657`. Private shared horse groups stay hidden unless the watch-groups migration is applied. `FEATURE_HORSE_WATCH_GROUPS=off` hides the routes. Migration `migrations/202701090001_horse_watch_groups.sql` is additive. Pair: `migrations/202701090001_horse_watch_groups.down.sql`. Deploy does not apply it. Apply with Actions → "Apply horse watch groups migration". That workflow uploads the SQL runner to the deploy user's home directory. To roll back, redeploy `238b0820a6d2a9d9a5f6d608d798cf01ac96f657`. Run the down file only after this API is no longer deployed.

# Barn collections pack

Pre-merge care approval is on `cursor/barn-care-approval-fd67`. Collections adds early warnings and an evidence pack. To roll back, revert the squash-merge. No migration.


# Barn care approval

Pre-merge race recap is on `cursor/barn-race-recap-fd67`. A vet or farrier bill over the threshold waits for approval. To roll back, revert the squash-merge. If `202701080008_barn_care_approval.sql` was applied, run `migrations/202701080008_barn_care_approval.down.sql`. Actions → "Apply barn care approval migration" applies the up file after deploy.


# Barn racing books flag

Pre-flag `main` is `7aa5ba3436530044fd94115b09441016dff31130`. Purse ledger migrations are applied. `ops/server-flags.env` sets `FEATURE_BARN_RACING_BOOKS=on`. To hide claim handoff and the purse ledger, set that value to `off` and let Apply server flags run. The migrations stay.


# Barn race recap

Pre-merge purse credits are on `cursor/barn-purse-credits-fd67`. Confirming a race recap writes start-cost charges. To roll back, revert the squash-merge. If `202701080007_barn_race_recap.sql` was applied, run `migrations/202701080007_barn_race_recap.down.sql`. Actions → "Apply barn race recap migration" applies the up file after deploy.

# Barn purse credits

Pre-merge purse ledger is on `cursor/barn-purse-ledger-fd67`. Confirming a purse start with credit-the-bill writes partner credits. To roll back, revert the squash-merge. If `202701080006_barn_purse_credits.sql` was applied, run `migrations/202701080006_barn_purse_credits.down.sql`. If `202701080005_barn_purse_ledger.sql` was applied, run `migrations/202701080005_barn_purse_ledger.down.sql` after that. Actions → "Apply barn purse ledger migrations" can apply or roll back.

# Invoice send without payments

Pre-merge `main` is `7cefc39735258ec35246af79c8e96412c0f8359f`. A barn can send a draft before payment settings are saved. To roll back, revert the squash-merge and run `migrations/202701080009_invoice_send_without_payments.down.sql`. Actions → "Apply invoice send without payments migration" applies the up file after deploy.

# Stallion photo-first directory order

Pre-merge `main` is `7cefc39`. Default directory order lists stallions with a photo first. Explicit sorts are unchanged. No migration. To roll this back, deploy `7cefc39`.

# Checked open flag

Pre-flag `main` is `8b790c0f62c37eb65c3b9dc42cd3e4364d6e56ed`. Migration apply run 52905142015 applied `202701080004_pregnancy_checked_open.sql`. `ops/server-flags.env` sets `FEATURE_PREGNANCY_CHECKED_OPEN=on`. To hide checked open, set that value to `off` and let Apply server flags run. The migration stays. The down file runs only when no pregnancy status is `open`.

# Checked open

Pre-merge `main` is `62f799afa0e81d93b4179ef2032a41075a4be1a6`. Recording an Open pregnancy check stays hidden unless `FEATURE_PREGNANCY_CHECKED_OPEN=on`. An Open check then closes the active pregnancy as `open`, keeps that row in history, sets the mare Open, and dismisses her pending pregnancy and foal-watch reminders. Migration `migrations/202701080004_pregnancy_checked_open.sql` adds `open` to the pregnancy status check. Pair: `migrations/202701080004_pregnancy_checked_open.down.sql`. Apply run 52905142015 applied it.

To roll the code back, set `FEATURE_PREGNANCY_CHECKED_OPEN` off and revert the squash-merge, or deploy `62f799afa0e81d93b4179ef2032a41075a4be1a6`. If the migration was applied, run the down file only when no pregnancy status is `open`.

# Catalog produce notes

Pre-merge `main` is `b5803d765a318a8a1edfa75c2222a6e23609e417`. Produce notes decode Fasig entities before stripping tags, so catalog breeding notes stay plain text. To roll back, redeploy `b5803d765a318a8a1edfa75c2222a6e23609e417`. No migration.

# Care record paper kinds

Pre-merge `main` is `80678ee8665b32c9a667a82f3d4ccb54593d9899`. Care records can store registration papers, a bill of sale, and other files. After a squash-merge, git revert `<squash-sha>` removes the routes. Run `migrations/202701080003_care_record_paper_kinds.down.sql` only when no record uses `registration`, `bill_of_sale`, or `other`. Deploy does not apply the migration.

Rollback SHA: `80678ee8665b32c9a667a82f3d4ccb54593d9899`.

# Catalog breeding facts

Pre-merge `main` is `362fd6464474b235a93f49767ba1f3691b672527`. Breeding facts stay hidden unless `FEATURE_CATALOG_BREEDING_STATUS=on`. To roll back, leave the flag off or redeploy `362fd6464474b235a93f49767ba1f3691b672527`. No migration.

# Catalog pages free

Pre-merge `main` is `54214ebbf84331597293395f3451667c649ac045`. Catalog pages open free. `ops/server-flags.env` sets `FEATURE_CATALOG_PAYWALL=off`, and Apply server flags writes that value after deploy. With the flag off, `GET /api/features` reports `catalogPaywall: false`, catalog pages return without Stripe, and the paid checkout code stays behind the flag. No migration.

To roll this back, set `FEATURE_CATALOG_PAYWALL=on` in `ops/server-flags.env` and let Apply server flags run, or redeploy `54214ebbf84331597293395f3451667c649ac045`. Turning the paywall back on would show Unlock again. Rollback SHA: `54214ebbf84331597293395f3451667c649ac045`.

# Pregnancy duplicate guard and soft delete

Pre-merge `main` is `add0e1f7`. `GET /mares/:horseId` no longer 503s when a mare has two active pregnancy rows. `POST /pregnancies` refuses a second active pregnancy for the same mare, stallion name, and conception date. Soft delete and restore stay behind `FEATURE_PREGNANCY_DELETE=on`. After merge, Actions → "Turn on pregnancy delete" sets that flag and reloads pm2. Migration `migrations/202701080002_pregnancy_soft_delete.sql` adds `deleted_at` and `deleted_by`. Pair: `migrations/202701080002_pregnancy_soft_delete.down.sql`. Deploy does not apply it. Dry-run cleanup: `npm run build && node scripts/cleanup-duplicate-pregnancies.cjs`. Do not pass `--apply` until the dry run is reviewed.

To roll this back, turn `FEATURE_PREGNANCY_DELETE` off and revert the squash-merge, or deploy `add0e1f7`. If the migration was applied, run the down file after the previous API is deployed.

# Horse lookup timeout and empty research

Pre-merge `main` is `f5d07dfde4fa467d131d7726def651b2148088b5`. Each Gemini or xAI lookup call times out on its own after it starts, default 90 seconds. A Gemini timeout or a grounded reply with no final text falls through to xAI web search. Grounded Gemini search does not send thinkingConfig. Jobs that failed with timeout, empty research, or HTTP 402 retry with the existing backoff. No migration.

To roll this back, revert the squash-merge, or deploy `f5d07dfde4fa467d131d7726def651b2148088b5`. Rollback SHA: `f5d07dfde4fa467d131d7726def651b2148088b5`.

# Horse lookup throttle, coverage, and error retry

Pre-merge `main` is `fb464a63a5648de4c82d14359c8d5851ed544a9f`. Public lookups run at most 2 provider calls at a time, with a short gap between calls. A Gemini HTTP 429 backs off with jitter, then falls back to xAI web search. Model JSON is repaired, the first balanced object is taken, and extraction retries once with a stricter prompt. Page view and backfill queue owner horses, community horses, and racing horses, including a newer horse that has no job yet. Errored jobs retry on a 5-minute schedule until the lookup is filled or confirmed not found. `/api/status` sets `horseLookup.alert` when any job is still in error, and the API logs `[horse-public-lookup] alert`. A Gemini HTTP 402, or a 403 quota error, opens a 1-hour cool-off and later lookups go straight to xAI web search. `horseLookup.gemini` is `payment_required` or `quota` during that cool-off. Horse pages keep the stored sire name on `sire` and put public sire details on `sireFacts` only when those details exist. Migration `migrations/202701070007_horse_lookup_jobs_racing.sql` lets jobs point at a racing horse. Pair: `migrations/202701070007_horse_lookup_jobs_racing.down.sql`. Deploy does not apply it. Until it is applied, owner and community jobs keep using the earlier table, and racing-horse jobs wait.

To roll this back, revert the squash-merge, or deploy `fb464a63a5648de4c82d14359c8d5851ed544a9f`. If the migration was applied, run the down file after the code rollback. Rollback SHA: `fb464a63a5648de4c82d14359c8d5851ed544a9f`.

# Update server env App Store flags


`feature_flags` on Update server env accepts `FEATURE_REPORTS`, `FEATURE_APPLE_SIGNIN`, and `FEATURE_APPLE_IAP`. Reverting removes those names from the allowlist. Flags already written on the server stay until they are set again.

# Deploy upload path

The production deploy uploads the API build to a unique file in the server home directory instead of `/tmp/stayblz-dist.tgz`. Reverting restores the `/tmp` upload. A leftover `/tmp` file owned by another user can make that upload fail again.

# App Store readiness

Pre-merge work is on `cursor/ios-app-store-ready-8d2d`. Reports, Sign in with Apple, and Apple purchases stay off unless `FEATURE_REPORTS`, `FEATURE_APPLE_SIGNIN`, and `FEATURE_APPLE_IAP` are exactly `on`. Migration `migrations/202701080001_app_store_readiness.sql` adds report, Apple link, and Apple purchase tables. Pair: `migrations/202701080001_app_store_readiness.down.sql`. Deploy does not apply it. Website Stripe checkout is unchanged.

To roll this back, turn the flags off and revert the squash-merge. If the migration was applied, run the down file after the previous API is deployed.

# Jameson feedback backfill

Pre-merge `main` is `e2dc2c850682847ad9f78c9a6530265fa084338b`. On API start, unless `JAMESON_BACKFILL` is off, the API stores the listed earlier feedback messages, posts one Jameson reply for each saying the request is being built, and sets those rows to in progress. A second start does not post again. No migration.

To roll this back, revert the squash-merge, or deploy `e2dc2c850682847ad9f78c9a6530265fa084338b`. Acknowledgments already posted stay in the chats.

# Jameson feedback webhook

Pre-merge `main` is `2aaa496649ec4138a44efb910470d10a17006d59`. After a new `jameson_feedback` row is saved, the API POSTs `jameson.feedback.created` to `JAMESON_WEBHOOK_URL` with `Authorization: Bearer` and `JAMESON_WEBHOOK_SECRET`. If either name is unset, nothing is sent. The chat send does not wait on the webhook. Actions → "Update server env" can write both names from the GitHub secrets `JAMESON_WEBHOOK_URL` and `JAMESON_WEBHOOK_SECRET`. `JAMESON_CAPTURE_STAFF` and `JAMESON_AUTO_ACK` default on when unset. Staff messages are captured, and Jameson posts one acknowledgment per new feedback row. Jameson's own posts are never captured. No migration.

To roll this back, revert the squash-merge, or deploy `2aaa496649ec4138a44efb910470d10a17006d59`.

# Horse public lookup, career summaries, and Keeneland catalog coverage

Pre-merge `main` is `98a3c8bc97086b11bfd1ff68c7ea9909bc0f76ab`. Horse pages can store a cited career summary, seasons, stakes, sales, catalog page, and whole-profile public facts. `FEATURE_HORSE_PUBLIC_LOOKUP_V2` and `FEATURE_HORSE_CAREER_SUMMARY` default on unless the env var is exactly `off`, because the owner ordered this live without a flag flip. Set either flag to `off` and that path matches the earlier answers: public-facts stays a preview, and stats stay the stored-race totals including 0. Migrations `202701070003_horse_public_lookup.sql`, `202701070004_horse_web_lookup_billing.sql`, `202701070005_keeneland_catalog_loader.sql`, and `202701070006_shanghai_tariff_seed.sql` are additive and are not applied by deploy. Each has a `.down.sql`. Equibase is not fetched. pm2 stays fork mode, 1 instance.

To roll the new behaviour back without reverting code, set `FEATURE_HORSE_PUBLIC_LOOKUP_V2=off` and `FEATURE_HORSE_CAREER_SUMMARY=off`, then reload the API. To roll the code back, revert the squash-merge, or deploy `98a3c8bc97086b11bfd1ff68c7ea9909bc0f76ab`. If the migrations were applied, run the matching `.down.sql` files in reverse order after the code rollback. Rollback SHA: `98a3c8bc97086b11bfd1ff68c7ea9909bc0f76ab`.

# Jameson product-feedback assistant

Pre-merge `main` is `e4db4e8b5392786850254badba3e40d4ecfa7f7b`. Group owners and platform admins in a group chat can turn Jameson on. Customer messages in those chats are captured for admin review. Progress posts happen only after an admin confirms. Migration `migrations/202701070001_jameson_feedback.sql` adds `jameson_channels` and `jameson_feedback`. Pair: `migrations/202701070001_jameson_feedback.down.sql`. Deploy does not apply it. Apply or undo by hand with Actions → "Apply Jameson feedback migration". Until it is applied, writes answer `503` `schema_pending`. `FEATURE_JAMESON=off` hides the feature. pm2 stays fork mode, 1 instance.

To roll this back, revert the squash-merge, or deploy `e4db4e8b5392786850254badba3e40d4ecfa7f7b`. If the migration was applied, run the rollback direction after the previous API is deployed.

# Foaling board days settled outside Stayblz

Pre-merge `main` is `d3bfe57dc236d36e594d27f7af0364591e16717b`. Owners and managers can mark foaling board days already paid outside Stayblz through a chosen date. Settle reuses `repro_boarding_stays.billed_through` and writes no Barn Office charge, invoice, or payment. No migration. pm2 stays fork mode, 1 instance.

To roll this back, revert the squash-merge, or deploy `d3bfe57dc236d36e594d27f7af0364591e16717b`. Stays already settled keep their `billed_through` date, so later bill-through still starts the next day. Rollback SHA: `d3bfe57dc236d36e594d27f7af0364591e16717b`.

# Barn Office payouts Available vs Stripe

Pre-merge `main` is `c56299ceb3ae924ba40f87efd63b31e78bd9aff2`. Barn Office Available is the lesser of the ledger and Stripe's connected-account available balance. Pending money keeps Stripe's `available_on` when Stripe provides one. A payout is refused before it starts if Stripe cannot pay that amount. Manual payouts and fee amounts are unchanged. No migration. pm2 stays fork mode, 1 instance.

To roll this back, revert the squash-merge, or deploy `c56299ceb3ae924ba40f87efd63b31e78bd9aff2`. Rollback SHA: `c56299ceb3ae924ba40f87efd63b31e78bd9aff2`.

# Stayblz pool texting add-on

Pre-merge `main` is `7d258ef8b5feaf404047269bb465fded1e5fc407`. Barn owners turn Texting on or off only when `FEATURE_SMS` and `FEATURE_SMS_SELF_SERVE_NUMBERS` are both exactly `on`. Unset, `off`, `ON`, or `true` keep today's staff-assigned dedicated numbers, the earlier invoice text, `siteOrigin()` pay links, and no short-token swap on text. `GET /api/features` then reports `smsSelfServeNumbers`. Pool texts start with the barn name. A client talking to two barns gets two pool numbers. Migration `migrations/202701070002_sms_self_serve_numbers.sql` is additive and is not applied by deploy. Pair: `migrations/202701070002_sms_self_serve_numbers.down.sql`. The monthly add-on fee is recorded and is not charged by this change. This change does not flip the flag, apply the migration, buy a number, or send a text.

To roll the new routes back without reverting code, set `FEATURE_SMS_SELF_SERVE_NUMBERS` off (or unset) and reload the API. To roll the code back, revert the squash-merge, or deploy `7d258ef8b5feaf404047269bb465fded1e5fc407`. If the migration was applied, run `migrations/202701070002_sms_self_serve_numbers.down.sql` after the code rollback. Rollback SHA: `7d258ef8b5feaf404047269bb465fded1e5fc407`.

Rollback of the flag is Actions → "Turn off SMS self-serve numbers".

# Client horse save with blank age or saddlecloth

Pre-merge `main` is `2e0ac15e73c07161607e5b0f85806ab5cb5ed367`. Saving a client's horse accepts a blank age, saddlecloth, or estimated value as 0, including the live Add a horse payload that sends `""` for those fields. Invalid horse details name the field. Barn Office client checks stay. No migration. pm2 stays fork mode, 1 instance.

To roll this back, revert the squash-merge, or deploy `2e0ac15e73c07161607e5b0f85806ab5cb5ed367`. Rollback SHA: `2e0ac15e73c07161607e5b0f85806ab5cb5ed367`.


# SB-127, SB-128, SB-129 live performance

Pre-merge `main` is `43878463fa74cffe3b492484ebc2d11e1fdad0b4`. The shared Claim Game board rebuilds about every 5 minutes and keeps serving the previous board. Snapshot writes and score stamping yield so a 4,000-horse pass does not freeze the event loop. Directory-table and runner-count stale-while-revalidate stay as landed in `98501a0b`. Guest directory pages are shared, and a signed-in viewer only sees that viewer's saved and owned flags. Top 20 Picks reuse one scored pool per board build, then drop started races from fresh, cached, and stale answers. Barn Office overview loads the billing summary and stable name together and does not cache money figures. No migration. pm2 stays fork mode, 1 instance.

To roll this back, revert the squash-merge, or deploy `43878463fa74cffe3b492484ebc2d11e1fdad0b4`. Rollback SHA: `43878463fa74cffe3b492484ebc2d11e1fdad0b4`.

# Barn Office invoice edit

Pre-merge `main` is `30d0103df44e2e9fe324a84b635bdba7edc98d88`. Owners and managers can edit an open unpaid invoice after send. Number, status, and pay link stay. Draft save is unchanged. Migration `202701060001_billing_invoice_edit.sql` is additive and is not applied by deploy. Apply or undo it with Actions → "Apply invoice edit migration" (`direction`: `apply` or `rollback`). Until it is applied, invoice reads, draft save, and payments keep working. Fee calculation is unchanged. pm2 stays fork mode, 1 instance.

To roll this back, revert the squash-merge, or deploy `30d0103df44e2e9fe324a84b635bdba7edc98d88`. If the migration was applied, run Actions → "Apply invoice edit migration" with `direction=rollback`, or run `migrations/202701060001_billing_invoice_edit.down.sql` after the code rollback. Rollback SHA: `30d0103df44e2e9fe324a84b635bdba7edc98d88`.

# Horse profile matches a Claim Game card across a country suffix

Pre-merge `main` is `2b54dde27909ee1f745d550ca25698c9ae1e7464`. The in-memory Claim Game card peek ignores a trailing country code. History caching, prefetch, and share reads stay as on main. No migration.

To roll this back, revert the squash-merge, or deploy `2b54dde27909ee1f745d550ca25698c9ae1e7464`. Rollback SHA: `2b54dde27909ee1f745d550ca25698c9ae1e7464`.

# Race briefing punctuation, bias wording, and weight unit

Pre-merge `main` is `98501a0b5b32a51a84522e875f1288ad49e0fbc1`. Runner briefs and projected-order reasons keep a period after every sentence. Each runner carries the stored weight unit, and FormFav kilograms convert to pounds only inside a plausible kilogram range. Ranking is unchanged. No migration. pm2 stays fork mode, 1 instance.

To roll this back, revert the squash-merge, or deploy `98501a0b5b32a51a84522e875f1288ad49e0fbc1`. Rollback SHA: `98501a0b5b32a51a84522e875f1288ad49e0fbc1`.

# Race briefing copy and model runner text

Pre-merge `main` is `1d65aeda154165085bef9b0ab7d3db901a7b5fe3`. Runner briefs and projected-order reasons stay stored-fact text. Form copy is shorter, FormFav `X` is a break, and a plain straight four-number Trifecta ticket is labeled Superfecta. Ranking is unchanged. No migration. pm2 stays fork mode, 1 instance.

To roll this back, revert the squash-merge, or deploy `1d65aeda154165085bef9b0ab7d3db901a7b5fe3`. Rollback SHA: `1d65aeda154165085bef9b0ab7d3db901a7b5fe3`.


# Horse profile reuses the cached Claim Game card

Pre-merge `main` is `7ed16e6dc57db3ef557d4ef00b84ea201479fa11`. When a horse is already on the in-memory Claim Game board, history, share, and claim-value copy that card's Stayblz Score. The read does not rebuild the board. Claim Game card version is unchanged. No migration.

To roll this back, revert the squash-merge, or deploy `7ed16e6dc57db3ef557d4ef00b84ea201479fa11`. Rollback SHA: `7ed16e6dc57db3ef557d4ef00b84ea201479fa11`.

# Stayblz AI Gemini model name sent to xAI or OpenAI

Pre-merge `main` is `7ed16e6dc57db3ef557d4ef00b84ea201479fa11`. After the Gemini chat switch, `STAYBLZ_AI_MODEL=gemini-3.8-flash` was sent to the xAI or OpenAI chat endpoint used by Stayblz AI tools. Those tools now keep the previous provider default model. Chat stays on Gemini. A race briefing that falls back because the model returned empty text is not metered. Stored-fact fallback copy is tidied. No migration. pm2 stays fork mode, 1 instance.

To roll this back, revert the squash-merge, or deploy `7ed16e6dc57db3ef557d4ef00b84ea201479fa11`. Rollback SHA: `7ed16e6dc57db3ef557d4ef00b84ea201479fa11`.

# Horse profile Stayblz Score and stored-profile gaps

Pre-merge `main` is `e433daf6296e753ac1cd43b97057893b9619e856`. Public horse history and share score a horse with the same stored Claim Game inputs, including the upcoming claiming tag and career facts carried from an earlier claim row. Empty stored-profile fields are filled on the response from those facts when the match is confident. Owner-entered profile values stay. Claim Game endpoints, `FEATURE_CLAIM_GAME_VALUATION_V2`, and stored rows are unchanged. No migration.

To roll this back, revert the squash-merge, or deploy `e433daf6296e753ac1cd43b97057893b9619e856`. Rollback SHA: `e433daf6296e753ac1cd43b97057893b9619e856`.

# SB-123 Stayblz AI usage breakdown and outcomes

Pre-merge `main` is `7492f1f920cd487d8611efca364ae88304709284`. `GET /api/ai/status` now includes `usage.byFeature`, which is why the `/ai` meter can show the per-feature split. `GET /api/ai/usage` adds aggregate `outcomes`, and admin or superadmin also get `platform.outcomes`. Members see only their own counts. Notes and prompts are not stored. No migration. Existing AI routes stay. pm2 stays fork mode, 1 instance.

To roll this back, revert the squash-merge, or deploy `7492f1f920cd487d8611efca364ae88304709284`. Rollback SHA: `7492f1f920cd487d8611efca364ae88304709284`.

# Horse-follow and care notification links


Pre-merge `main` on 2026-12-28 was `77ed3c129d5606957dd7e0011264054abd616cb2`. A horse-follow prompt for a race-data horse with no racing-record match opens `/h/` plus the existing `ff_` share id and `?promptFollow=1`. Registry membership reminders open `/account/preferences`. Staff care alerts open `/administration`. Member transfer alerts still open `/care/transfers`. No migration.

To roll this back, deploy `77ed3c129d5606957dd7e0011264054abd616cb2` and reload. No tables change.

# Claim Game valuation V2 flag

Pre-merge `main` is `a7f9f48eeab097e914ea933eb199bd10c7bf0967` (Anna live billing answers and assistant speech, #451). Recalibrated Claim Game commercial values and the Age & runway Stayblz Score adjustment stay off unless `FEATURE_CLAIM_GAME_VALUATION_V2` is exactly `on`. Unset, `off`, `ON`, or `true` keep the legacy stacked estimate and score. Card cache version is 3 while the flag is on and 2 while it is off, so cached cards rebuild on either flip. Price-tier lists and pick details now also send top-level `record` and `careerStarts`. No migration.

To roll the new valuation back without reverting code, set `FEATURE_CLAIM_GAME_VALUATION_V2` off (or unset) and reload the API. To roll the code back, revert the squash-merge, or deploy `a7f9f48eeab097e914ea933eb199bd10c7bf0967`. Rollback SHA: `a7f9f48eeab097e914ea933eb199bd10c7bf0967`.

Rollback is Actions → "Turn off Claim Game Valuation V2".

# Barn Office invoice email

Pre-merge `main` is `c56299ceb3ae924ba40f87efd63b31e78bd9aff2`. Owners and managers can email an open invoice, send a payment reminder, resend a receipt, and send a manual collections email. Each of those sends needs `confirm: true`. `GET /invoices/:id` returns both `emailActions` and the invoice-edit fields `canEdit` and `editBlockedReason`. Pay-token checks and new tokens use main's `isPayToken` and `issuePayToken`. Stored 64-character hex and 22-character base64url pay tokens are reused. These rollback notes sit about 10 entries below the top. Autopilot still does not email clients. No migration. pm2 stays fork mode, 1 instance.

To roll this back, revert the squash-merge, or deploy `c56299ceb3ae924ba40f87efd63b31e78bd9aff2`. Rollback SHA: `c56299ceb3ae924ba40f87efd63b31e78bd9aff2`.

# Anna live billing answers and assistant speech

Chat accepts `pageContext.stableId`, auto-resolves a single owned or managed barn, and still checks membership. Read-only Barn Office questions use that barn's live billing summary. `POST /api/ai/assistant/speech` returns natural TTS audio or `503`. No migration. pm2 stays fork mode, 1 instance.

To roll this back, revert the squash-merge, or deploy `89b9eb087bce7eeee4b934e913fa9b7b01c56565`. Rollback SHA: `89b9eb087bce7eeee4b934e913fa9b7b01c56565`.

# Barn Office QuickBooks and Google Sheets invoice import

Pre-merge `main` is `387224ecf4d05009fe29b8867825a731b3ae00cd`. Preview reads pasted Google Sheets and barn CSV files, `GET /status` reports whether Intuit OAuth is configured, and import matches existing barn clients and horses. Flag `FEATURE_QUICKBOOKS_IMPORT` stays off. No migration. `#454`'s invite preview and `#387`'s Challenge slot fixes stay in place.

To roll this back, revert the squash-merge, or deploy `387224ecf4d05009fe29b8867825a731b3ae00cd`. Rollback SHA: `387224ecf4d05009fe29b8867825a731b3ae00cd`.

# Stakes upcoming vs past buckets

Pre-merge `main` is `e766e2b0985779433e50777823aac77bbf1e5d7f`. Nominations / Stakes can split upcoming races from past races, keep a late or supplemental payment window on the upcoming list, and attach a stored Stayblz result to a past stake only when track, date, and stakes name match one verified chart. Hidden unless `FEATURE_STAKES_UPCOMING_PAST` is exactly `on`. While off, `GET /api/nominations/races` stays the mixed list and race cards omit `statusBucket`, `latePayAvailable`, and `result`. No migration. Equibase is not requested. pm2 stays fork mode, 1 instance.

To roll this back, leave `FEATURE_STAKES_UPCOMING_PAST` unset or set it to `off`, then deploy `e766e2b0985779433e50777823aac77bbf1e5d7f`. Rollback SHA: `e766e2b0985779433e50777823aac77bbf1e5d7f`.

# Older /messages redaction target fix

Pre-merge `main` is `9b45cd656a7e4d81010ae6c7266e5f90011d18e6` (older-three redaction target, #467). The "Redact Dec 11 messages preview" workflow now writes the `target` input directly into the remote script as `REDACT_TARGET`, because `appleboy/ssh-action` overwrites a `TARGET` env var with its own binary path. Workflow-only change. pm2 stays fork mode, 1 instance.

To roll back, revert the squash-merge, or deploy `9b45cd656a7e4d81010ae6c7266e5f90011d18e6`. Rollback SHA: `9b45cd656a7e4d81010ae6c7266e5f90011d18e6`.

# Older /messages connection-string redaction (target=older-three)

Pre-merge `main` is `1275d0c7d2220951746b2b0bb2e337bde0de81b2` (duplicate horse handoff fix, #468). Adds a `target` input (`dec11` default, `older-three`) to Actions → "Redact Dec 11 messages preview". `target=older-three` replaces only the Postgres connection string inside the three older `personal_messages` rows `14089f3e-f768-4240-abd9-5d2da4ab8d1d`, `69232b24-49a2-478c-adde-ce9f766dd38d` and `56d7d977-fb84-4a68-9674-c781b599c7af` (conversation `c30cf012-81d6-458f-8c10-8a078c8048f1`) with `[redacted — credential rotated]`, keeping the rest of each message. No app code change, no migration. pm2 stays fork mode, 1 instance.

To roll back the code, revert the squash-merge, or deploy `1275d0c7d2220951746b2b0bb2e337bde0de81b2`. The redaction itself replaces message text and is not undone by reverting code. Rollback SHA: `1275d0c7d2220951746b2b0bb2e337bde0de81b2`.

# Invoice pay-link preview card

Pre-merge `main` is `2e0ac15e73c07161607e5b0f85806ab5cb5ed367` after `#491`. This change includes PR #488 short pay links plus the invoice preview card. `GET /api/pay/:token/preview` returns barn name, invoice number, remaining balance in cents, due date, status, and the barn preview message. It does not return client name, contact details, line items, or memo. Barns set `payPreviewMessage` in billing settings. Migration `migrations/202701010007_pay_preview_message.sql` adds `billing_merchants.pay_preview_message`. Pair: `migrations/202701010007_pay_preview_message.down.sql`. PR #488 also needs `migrations/202701010006_short_pay_links.sql` (down: `migrations/202701010006_short_pay_links.down.sql`). Deploy does not apply either file. Apply or undo both by hand with Actions → "Apply pay link preview migrations" (`direction=apply` or `direction=rollback`). Until `007` is applied, previews use `Thank you for your business.` and writes of `payPreviewMessage` answer `503` `schema_pending`. Until `006` is applied, new pay links stay 64-character tokens. `006` does not redefine `billing_invoice_send`. `#494` invoice edit stays: an edited open invoice keeps its pay token. These rollback notes sit about 15 entries below the top.

To roll this back, revert the squash-merge, or deploy `2e0ac15e73c07161607e5b0f85806ab5cb5ed367`. Apply the down migrations only after this API is no longer deployed, `007` first and then `006`. Rollback SHA: `2e0ac15e73c07161607e5b0f85806ab5cb5ed367`.

# Short invoice pay links

Pre-merge `main` is `1d65aeda`. New pay tokens are 22 base64url characters after the migration. Existing 64-character hex links still work. Until the migration is present, this API keeps issuing 64-character tokens and previews fall back. The migration itself still writes 64-character tokens on send, so the currently deployed API keeps working if the migration lands first. Rolling this API back after short links have been sent breaks those short links: the previous API accepts only 64-character tokens. The down file restores 64-character-only lookup; short tokens already stored stop resolving.

To roll this back, revert the squash-merge, or deploy `1d65aeda154165085bef9b0ab7d3db901a7b5fe3`. Apply the down migration only after this API is no longer deployed. Rollback SHA: `1d65aeda154165085bef9b0ab7d3db901a7b5fe3`.

# Horse handoff duplicate sends and slow delivery

Pre-merge `main` is `ef994352` (Claim Game test date-rollover fix, #469). `POST /api/horse-handoffs` now returns an existing open handoff (`200`, `deduplicated: true`) when the same sender sends the same horses to the same recipient within 5 minutes, honors an optional `Idempotency-Key` header, and answers within 4 s even when the text or email provider hangs. No migration, flag, or production data change.

To roll this back, revert the squash-merge, or deploy `ef9943527e07070424fc1b7fea9095fcbdea1ec1`. Rollback SHA: `ef9943527e07070424fc1b7fea9095fcbdea1ec1`.

# Claim Game test date-rollover fix

Pre-merge `main` is `f6c087aa2e5a8b401d021926375dadb7569e5b4f` (Dec 11 messages preview redaction workflow, #466). Test-only: `tests/claim_game_career_snapshot.test.cjs` and `tests/claim_picks_filtered_speed.test.cjs` pin the Claim Game board clock to midday Utah time on the seeded Utah-today date, so they no longer fail between Eastern midnight and Utah midnight. No app code, migration, or production behavior change. pm2 stays fork mode, 1 instance.

To roll back, revert the squash-merge, or deploy `f6c087aa2e5a8b401d021926375dadb7569e5b4f`. Rollback SHA: `f6c087aa2e5a8b401d021926375dadb7569e5b4f`.

# Multi-horse handoff V1 API

Pre-merge `main` is `443e5464` (Dec 11 messages inspection progress and bounded scans, #465). Adds `/api/horse-handoffs` and `/api/public/handoffs/:token` routes, the follow-up job (24h, 72h, 7d until accepted), and additive migration `migrations/202701010005_horse_handoffs.sql` (new tables `horse_handoffs` and `horse_handoff_horses`, five indexes). Jason Berry approved (Dec 27, 2026, 8:37 PM MT) merging this and applying the migration by hand. Deploy does not apply that file; it is applied by Actions -> "Apply horse handoff migration". Until it is applied, the routes answer 503 `schema_pending`. The apply runner checks that both tables and the five indexes exist after apply. pm2 stays fork mode, 1 instance.

To roll this back, revert the squash-merge, or deploy `443e5464c15cf29e6d166498717102d4c4abee4d`. If the migration was applied, the tables can stay unused, or drop only them with `migrations/202701010005_horse_handoffs.down.sql` (with approval). Rollback SHA: `443e5464c15cf29e6d166498717102d4c4abee4d`.

# Public horse profile Quarter Horse breed, dam sire, career, and pedigree links

Pre-merge `main` is `d504436`. `gallops` Quarter Horses are labeled from race, token, stallion-directory, or short-sprint evidence instead of defaulting to Thoroughbred. The PR uses only Stayblz's own stored data; `equibaseProfile.ts` is unchanged from `d504436`. An empty stored dam sire does not clear a known one, `/share` fills empty pedigree fields from the `ff_` token, `profile.career` follows a fuller stored career, and history and share responses add stored-first `pedigreeLinks`. No migration.

To roll this back, revert the squash-merge, or deploy `d5044361a12569d22930af6b607ec3cbaaca59b5`. Rollback SHA: `d5044361a12569d22930af6b607ec3cbaaca59b5`.
# SB-079 Barn Office Clients read indexes

Pre-merge `main` is `c284724`. Migration `migrations/202701010004_sb079_billing_clients_indexes.sql` adds `billing_invoices_stable_open`, `billing_invoices_stable_client_created`, `billing_horse_owners_client_stable`, `billing_charges_stable_client_status`, and `accounts_lower_email`. Deploy does not apply that file. Pair: `migrations/202701010004_sb079_billing_clients_indexes.down.sql`, which drops only those five indexes. The Clients list and client detail return the same answers without the indexes. No route change. pm2 stays fork mode, 1 instance.

To roll this back, revert the squash-merge, or deploy `c284724ebfd852169baf6b1e22c179528099ba6e`. If the indexes were applied, they can stay, or drop only them with `migrations/202701010004_sb079_billing_clients_indexes.down.sql`. Rollback SHA: `c284724ebfd852169baf6b1e22c179528099ba6e`.

# Claim Game comma-separated sex filter (#301)

Pre-merge `main` is `248c33eb0254d18b904e8b90e413b8ae4ecfb54a`. Signed-in `GET /api/claim-game/board` and `GET /api/claim-game/entries` accept `sex` as one token or a comma list such as `fm,ce`, and a horse matches when its sex fits any listed token. `#380`'s My Targets hydration and `#377`'s trainer cards stay. No migration.

To roll this back, revert the squash-merge, or deploy `248c33eb0254d18b904e8b90e413b8ae4ecfb54a`. Rollback SHA: `248c33eb0254d18b904e8b90e413b8ae4ecfb54a`.

# Claim Game trainer cards and ranked track-trainer lists (#377)

Pre-merge `main` is `fe6fb35dabe8273358858dfe0e4a24198f360f84`. Adds signed-in `GET /api/claim-game/trainer-card?trainer=&track=`, adds trainer track stats and Stayblz match fields to picks and board, and ranks `GET /api/claim-game/track-trainers?track=` with Stayblz-active trainers first. `#380`'s My Targets hydration and `/targets` aliases stay. No migration.

To roll this back, revert the squash-merge, or deploy `fe6fb35dabe8273358858dfe0e4a24198f360f84`. Rollback SHA: `fe6fb35dabe8273358858dfe0e4a24198f360f84`.

# Member invite V1 preview

Pre-merge `main` is `d487b24`. Adds read-only `GET /api/public/invite-preview?ref=<uuid>`. No migration.

To roll this back, revert the squash-merge, or deploy `d487b24f77cc8015d2ff7395d37c551105908908`. Rollback SHA: `d487b24f77cc8015d2ff7395d37c551105908908`.


# SB-078 expired-session renewal budget

Pre-merge `main` is `b7d0584f398f`. `/api/auth/session` and `/api/auth/refresh` stop waiting on a provider refresh after 5 s and answer 503 without clearing cookies. No migration.

To roll this back, revert the squash-merge, or deploy `b7d0584f398f33c813451042dd8374b0fa988cf8`. Rollback SHA: `b7d0584f398f33c813451042dd8374b0fa988cf8`.

# Claim Game Stayblz Score stored-profile wiring

Pre-merge `main` is `3788b3e`. Claim Game cards fill missing record, earnings, and sales from a same-horse `formfav_horse_profiles` row, read stored `racing_workouts`, leave unchecked own black type `null`, and rebuild cached pick cards when `cardVersion` is stale. `#441`'s snapshot version 2 and career-fact restore stay in place. `#442`'s member-profile Virtual Stable horses, `#445`'s foaling boarding billing, and `#446`'s foaling alert recipients stay in place. No migration. pm2 stays fork mode, 1 instance.

To roll this back, revert the squash-merge, or deploy `3788b3e07a588dfbd3906da61be4dfce13ce69f3`. Rollback SHA: `3788b3e07a588dfbd3906da61be4dfce13ce69f3`.

# Claim Game Top 20 picks and board speed

Pre-merge `main` is `3788b3e07a588dfbd3906da61be4dfce13ce69f3`. Signed-in `/api/claim-game/picks` reuses a recent presented answer for filtered rule queries such as `allowedSexes`, and `/api/claim-game/board` serves the last presented page while a refresh runs. A completed rebuild still replaces that page. `#441`'s career comps and snapshot version 2 stay in place. Request paths do not rebuild the shared board. No migration. pm2 stays fork mode with 1 instance.

To roll this back, revert the squash-merge, or deploy `3788b3e07a588dfbd3906da61be4dfce13ce69f3`. Rollback SHA: `3788b3e07a588dfbd3906da61be4dfce13ce69f3`.

# Client Foaling Tracker sharing

Barn staff manage live read-only Foaling Tracker shares at `/api/workspace/reproduction/client-shares`. Signed-in clients read `/api/reproduction/shared-foaling-tracker`. A direct link uses `/api/reproduction/shared-foaling-tracker/token/:token`. `public.repro_client_shares` stays the one-horse report token table. Live multi-mare shares use `repro_client_foaling_shares` and `repro_client_foaling_share_mares`. Migration `migrations/202612310011_repro_client_foaling_shares.sql` is additive and is not applied by deploy. Pair: `migrations/202612310011_repro_client_foaling_shares.down.sql`. Optional photo check-in and camera tables are read when present. Client payloads never include camera stream URLs or credentials.

To roll this back, revert the squash-merge. If the migration was applied, run `migrations/202612310011_repro_client_foaling_shares.down.sql` after the code is no longer deployed.

# Foaling alert recipients and daily Stayblz Chat DM summaries

Pre-merge `main` is `f58ae0a`. Owners and managers can configure foaling alert recipients. Due reproduction reminders also notify those recipients, and a daily job can send one Stayblz Chat DM summary per recipient during foaling season. Reminder and daily-summary alerts also send independent email and SMS backups. Migration `202612310010_repro_alert_recipients.sql` is additive, has a down file, and is not applied by deploy. `#445`'s boarding stays stay in place.

To roll this back, revert the squash-merge, or deploy `f58ae0aaceeff3e1cedb4b2ea224040a78262b71`. Leave the new tables in place unless a down migration is approved. Rollback SHA: `f58ae0aaceeff3e1cedb4b2ea224040a78262b71`.

# Foaling day-rate boarding and service billing

Pre-merge `main` is `50f1e4a`. Owners and managers can start Wyoming foaling board stays, bill unbilled days into Barn Office `billing_charges`, log one-off foaling services, and list those charges. Migration `migrations/202701010002_repro_boarding_stays.sql` is additive and is not applied by deploy. Pair: `migrations/202701010002_repro_boarding_stays.down.sql`. Until that file is applied, `/api/workspace/reproduction/foaling-billing` answers `503` `schema_pending`. pm2 stays fork mode, 1 instance.

To roll this back, revert the squash-merge, or deploy `50f1e4a6bc04a5aeb6f62d79f1a4d6dc6f488e73`. If the migration was applied, run Actions → "Apply reproduction migration" with `direction=rollback` after the code is reverted, or run the boarding down file first. Rollback SHA: `50f1e4a6bc04a5aeb6f62d79f1a4d6dc6f488e73`.

# Member profiles show Virtual Stable horses

Pre-merge `main` is `6e8e16297e92ad25c17f269b1412be4d5584c8f6`. Unset horse privacy stays `members` (the signed-in public setting). Member profiles list personal `virtual_horses` with owned horses, deduped by link or normalized name, and the profile horse count matches that list. Explicit `private` still hides the list. No migration. pm2 stays fork mode, 1 instance.

To roll this back, revert the squash-merge, or deploy `6e8e16297e92ad25c17f269b1412be4d5584c8f6`. Rollback SHA: `6e8e16297e92ad25c17f269b1412be4d5584c8f6`.

# Claim Game career comps after snapshot restore

Pre-merge `main` is `33610a236766`. Disk snapshots are version 2, restore re-attaches recent `claim_game_value_entries` sales and earnings, and `/picks`, `/board`, and `/watchlist` return those comps. `#440`'s `$NNK` parsing and `#439`'s event-loop yields stay in place. No migration. pm2 stays fork mode, 1 instance.

To roll this back, revert the squash-merge, or deploy `33610a2367660f6846bafbcf92721452d9b26ca8`. A leftover version 2 snapshot is ignored by older code only if that code still requires version 1; after rollback, delete `/tmp/stayblz-claim-board.json` if the restored board looks stale. Rollback SHA: `33610a2367660f6846bafbcf92721452d9b26ca8`.

# Claim Game board scores, career-fact fallback, and $NNK sale parsing

Pre-merge `main` is `f0147a6`. `/board` rows carry `stayblzScore`, `minScore` and Optional Claimers filter on the server, recent historical value-report career facts fill upcoming horses with no same-day row, and `$260K` parses as `260000`. `#439`'s 40-horse yields and snapshot restore stay in place. `#435`'s mare pregnancy fields stay in place. No migration. pm2 stays fork mode, 1 instance.

To roll this back, revert the squash-merge, or deploy `f0147a66b0091044d2820948b32281182705fee7`. Rollback SHA: `f0147a66b0091044d2820948b32281182705fee7`.

# Mare pregnancy and foaling fields

Pre-merge `main` is `ae9ff17`. `GET /mares` and mare detail return in-foal stallion, breed dates, conception, expected foaling, foal-watch start, and `foaledAt`. `PATCH /mares/:horseId` can write those fields onto the pregnancy, linked cycle, and foaling record. No migration. pm2 stays fork mode, 1 instance.

To roll this back, revert the squash-merge, or deploy `ae9ff17`. Rollback SHA: `ae9ff17`.

# Claim Game warm-up event-loop freeze and RSS spike

Pre-merge `main` is `de1934475e969ec5dd1605221d0fe8f993306196`. After `#436`, Claim Game board warm-up still froze `/api/health` for about 41 seconds and lifted `stayblz-api` RSS by about 166 MiB on the 903 MB instance. Board rebuild, picks scoring, photo matching, and stored-runner matching now yield every 40 horses. Snapshot restore drops the extra parsed copy. Lightweight boot warm-ups run before the Claim Game rebuild. A throttled event-loop lag warning names the active boot job. `#434`'s comps fields and in-memory 1st-dam fill stay in place. No migration. pm2 stays fork mode, 1 instance.

To roll this back, revert the squash-merge, or deploy `de1934475e969ec5dd1605221d0fe8f993306196`. Rollback SHA: `de1934475e969ec5dd1605221d0fe8f993306196`.

# Claim Game comps, 1st-dam matching, and filtered-board speed

Pre-merge `main` is `b2dc776`. Top Picks and My Targets parse stored sale strings into comps and a commercial estimate. 1st-dam black type is applied from the in-memory pedigree cache and shared across foals of the same dam. Filtered board reads stay on the warm board cache. Snapshot restore stays async and yielding from `#432`. Boot warm-ups stay on `#436`'s sequential queue. `#438`'s verified AI Fill registration numbers stay in place. No migration. pm2 stays fork mode, 1 instance.

To roll this back, revert the squash-merge, or deploy `b2dc776`. Rollback SHA: `b2dc776`.

# Add Horse AI Fill registration number

Pre-merge `main` is `c059e96`. `POST /api/horses/ai-fill` returns a verified `registrationNumber` when a public page published one. `QH 4847210` and `AQHA #4847210` become `4847210`. An unpublished or junk number stays `null`. Broodmare lookup and close sire-spelling matching stay in place. No migration.

To roll this back, revert the squash-merge, or deploy `c059e96`. Rollback SHA: `c059e96`.

# Post-boot freeze, database_busy storm, and cold-read latency

Pre-merge `main` is `4f4f1c7aea229240da1dcedadf34721fe3b8e4b7`. After `91bbef6`, staggered warm-ups still overlapped and froze the event loop for about 50 seconds, background jobs filled the PostgREST pool, and cold hip, stallion, and horse-profile reads stayed slow. Boot warm-ups now share one sequential queue. Background database work keeps a quarter of the pool. FormFav saved-copy lookups back off on `database_busy`. Hip detail caches sales and houses, stallion detail is remembered for 60 seconds, and horse history bounds the entries-ahead scan. Deploy waits for `/api/health` before the upload-size probe. No migration. pm2 stays fork mode, 1 instance.

To roll this back, revert the squash-merge, or deploy `4f4f1c7aea229240da1dcedadf34721fe3b8e4b7`. Rollback SHA: `4f4f1c7aea229240da1dcedadf34721fe3b8e4b7`.

# Add Horse AI Fill sire typos and broodmares

Pre-merge `main` is `91bbef6`. `POST /api/horses/ai-fill` keeps a registered horse when the typed sire is a close spelling of the published sire, returns the published spelling, and notes the correction. Horse-name matching stays exact after folding. A genuinely different sire is still rejected. The Gemini prompt covers broodmares and AQHA horses sired by Thoroughbreds. A sire mismatch or empty first pass retries once by horse name inside the existing timeout. No migration.

To roll this back, revert the squash-merge, or deploy `91bbef6`. Rollback SHA: `91bbef6`.

# API health hangs, deploy 502 window, and refresh-token logout

Pre-merge `main` is `ff617d9498b77d6fa01b09a18ffb249d008c570b`. `/api/health` hung 12–30s after restart because boot imported every scheduler before listen and then started the heavy warm-ups together. The API now listens first, lazy-loads schedulers, and staggers Claim Game, FormFav, catalog, race briefing, racing overview, Challenge, horse career, and pedigree warm-ups. Claim Game snapshot reads use async file I/O and board building yields so health stays responsive. Deploy no longer starts a second Node process to download Fasig-Tipton catalogs after `pm2 reload`. A refresh token rotated in the last 25 seconds can be retried without `clearSession`. Actions → "Read server logs" prints a redacted pm2/nginx snapshot. No migration. pm2 stays fork mode, 1 instance.

To roll this back, revert the squash-merge, or deploy `ff617d9498b77d6fa01b09a18ffb249d008c570b`. Rollback SHA: `ff617d9498b77d6fa01b09a18ffb249d008c570b`.

# Stallion stud-fee accuracy

Pre-merge `main` is `64273ac`. Farm-page stud fees are taken only from that stallion's own fee field. A related-stallion carousel, purse, sale price, or first `$` amount is ignored; an unmatched fee stays `null`. `npm run stallions:fees` is dry-run only. Migration `migrations/202612310009_stallion_stud_fee_accuracy.sql` is not applied by deploy. Pair: `migrations/202612310009_stallion_stud_fee_accuracy.down.sql`. Until it is applied, live listings keep the old fees. pm2 stays fork mode, 1 instance.

To roll this back, revert the squash-merge, or deploy `64273ac`. If the migration was applied, run the down file after the code is no longer deployed. Rollback SHA: `64273ac`.

# Claim Game free beta, watchlist alerts, and My Targets parity

Pre-merge `main` is `4992131`. Claim Game stays free for signed-in members while bugs are being refined. Status copy no longer quotes `$99/month`. A transient consent read does not answer `402 CONSENT_REQUIRED`. Pre-race alerts read `claim_game_watchlist` rows with `alert_before_post = true`. My Targets returns the same live black-type, stakes, and comps fields as Top 20 Picks, and past races move to `pastTargets` unless `includePast=true`. 1st-dam black type matches normalized dam names. `/status` and board reads do not wait on a background rebuild. Set `CLAIM_GAME_FREE=off` to restore the paid gate. No migration. pm2 stays fork mode, 1 instance.

To roll this back, revert the squash-merge, or deploy `4992131`. Rollback SHA: `4992131`.

# Update server env workflow input limit

Pre-merge `main` is `a06a52c`. Actions → "Update server env" stays `workflow_dispatch` only. The 15 on/off feature and nomination flags now share one `feature_flags` input so the workflow stays under GitHub's 25-input limit. Blank `feature_flags` leaves those flags untouched. Secrets upserts, `.env` backup/rollback, `pm2 reload`, and health checks stay the same. This change does not run the workflow.

To roll this back, revert the squash-merge, or restore `.github/workflows/update-server-env.yml` from `a06a52c`. Rollback SHA: `a06a52c`.


# Session and avatar tail latency

Pre-merge `main` is `9c2aaf2`. `POST /api/auth/session` reads the account beside the provider check and does not start `ensure_account` after a failed account read. `GET /api/avatars/lookup` keeps a short per-id memory and answers 200 with a cached or empty map when the lookup is slow or fails. `/api/catalog/recent` waits at most 2.5 seconds on a cold read. Migration `migrations/202701010001_session_avatar_catalog_reads.sql` adds `auction_hip_index_recent` (if missing) and `auction_catalog_search_hip`. Deploy does not apply that file. Pair: `migrations/202701010001_session_avatar_catalog_reads.down.sql`. The routes work without the indexes. pm2 stays fork mode, 1 instance.

To roll this back, revert the squash-merge, or deploy `9c2aaf2`. If the migration was applied, run the down file after the code is no longer deployed. The down file drops only `auction_catalog_search_hip`. Rollback SHA: `9c2aaf2`.

# Claim Game 1st-dam black type and filter speed

Pre-merge `main` is `e55be18`. A pedigree-cache dam row's own black type now marks every foal, suffix name matches stay on chunked `IN` lookups, and Mares & Fillies plus 1st-dam black type reads the settled board. Status, filter counts, and filtered boards stay on the in-memory board. GitHub Actions runs the Claim Game regression tests on every pull request and before deploy. No migration. pm2 stays fork mode, 1 instance.

To roll this back, revert the squash-merge, or deploy `e55be18`. Rollback SHA: `e55be18`.

# AQHA registration document stamps, signatures, and mail-only send

Pre-merge `main` is `11ada02a`. Card numbers stay on the payment row. Wizard labels stamp the matching PDF boxes. Owner signature lines are added where the official form had only a printed rule. Transfer Reply-To stays the owner email. Transfer, Duplicate, Lease, and Embryo stay mail-only. International Registration returns a signable values PDF. No migration. Saved signatures still need `migrations/202612310008_registry_account_signature.sql` if that table is missing; live `GET /api/registry-documents/signature` already returns 200. pm2 stays fork mode, 1 instance.

To roll this back, revert the squash-merge, or deploy `11ada02a`. Rollback SHA: `11ada02a`.

# AQHA registry documents, saved signature, and returned papers

Pre-merge `main` is `af9b5c8`. Prefill loads the owner's billing address and AQHA ID, Horse Name Change maps ADDRESS/CITY STATE/EMAIL/DATE, and Stayblz can save one signature, email a signed PDF to the catalog AQHA address, and store returned papers on Registration & papers. Migration `migrations/202612310008_registry_account_signature.sql` is additive and is not applied by deploy. Pair: `migrations/202612310008_registry_account_signature.down.sql`. Until that file is applied, signature routes answer `503` `schema_pending` and filings still save. `FEATURE_REGISTRY_DOCUMENT_CENTER=off` hides the document routes. pm2 stays fork mode, 1 instance.

To roll this back, revert the squash-merge, or deploy `af9b5c8`. If the migration was applied, run the down file after the code is no longer deployed. Rollback SHA: `af9b5c8`.

# Challenge drawn-signature size

Pre-merge `main` is `bd5c5c2`. `POST /api/challenge/signatures` and `POST /api/challenge/w9` read JSON up to 2 MB after sign-in, and a drawn signature may be a Retina PNG data URL up to 1 MB. Other routes keep the 32 KB body cap. Migration `migrations/202612310007_challenge_drawn_signature_size.sql` raises `challenge_signatures.signature_data` from 64 KB to 1.5 million characters. Deploy does not apply that file. Pair: `migrations/202612310007_challenge_drawn_signature_size.down.sql`. Until the migration is applied, a drawn signature longer than 64 KB still fails on insert. pm2 stays fork mode, 1 instance.

To roll this back, revert the squash-merge, or deploy `bd5c5c2`. If the migration was applied, run the down file after the code is no longer deployed. The down file fails if any stored signature is already longer than 64 KB. Rollback SHA: `bd5c5c2`.


# Claim Game filtered board 503 guard

Pre-merge `main` is `b63a998`. Black-type enrichment for Race Entries filters looks up stored stakes finishes in small batches and does not page the whole horse tables. A transient Claim Game status or watchlist read no longer answers 503 `claim_game_unavailable` for every Claim Game route. A missing Claim Game migration still does. No migration. pm2 stays fork mode, 1 instance.

To roll this back, revert the squash-merge, or deploy `b63a998`. Rollback SHA: `b63a998`.


# Race-list sex restriction on FormFav meetings


Pre-merge `main` is `079c0f5`. When FormFav or the stored catalog already lists a track, `mergeEntriesAhead` copies Horse Racing Nation `conditions` onto races that lack them and recomputes `sexRestriction`. Meeting shaping keeps `conditions` from FormFav and stored catalog rows. `FEATURE_ENTRIES_AHEAD` stays off unless it is exactly `on`. No migration. pm2 stays fork mode, 1 instance.

To roll this back, revert the squash-merge, or deploy `079c0f5`. Rollback SHA: `079c0f5`.

# Hybrid ranch and outsourced breeding

Pre-merge `main` is `cebd8b8`. Reproduction mares, cycles, checks, and embryo transfers store in-house or outsourced clinic fields. ICSI sessions can freeze produced embryos into Frozen Embryos. `billingClientId` links Barn Office clients on mares, frozen embryos, ICSI sessions, and inventory horses. Migration `migrations/202612310006_reproduction_hybrid.sql` is additive and is not applied by deploy. Pair: `migrations/202612310006_reproduction_hybrid.down.sql`. Until that file is applied, existing reproduction routes keep working and ICSI routes answer `503` `schema_pending`. pm2 stays fork mode, 1 instance.

To roll this back, revert the squash-merge, or deploy `cebd8b8`. If the migration was applied, run the down file after the code is no longer deployed. Rollback SHA: `cebd8b8`.

# Live API stall freeze

Pre-merge `main` is `c462f51`. `/api/health` answers before CORS, the rate limiter, JSON parsing, and the PostgREST gate. Catalog warm-up, racing overview leaders, saved meetings range reads, and HTML race-card parsers no longer pull unbounded history or rescan unclosed table rows on the Node thread. No migration. pm2 stays fork mode, 1 instance.

To roll this back, revert the squash-merge, or deploy `c462f51`. Rollback SHA: `c462f51`.

# Nominations, Challenge, and horse-media read speed

Pre-merge `main` is `720539d`. `GET /api/nominations/my-schedule` and `/api/nominations/races` share published events, horse facts, and document counts, and nomination or payment writes drop that member's saved answers. Challenge `config`, `slots`, `pool-summary`, `activity`, `my-barn`, and `payout-ledger` reuse a 45s read that stays available while a refresh runs, and the process warms those reads after boot. `GET /api/community/media/horse/:id` still checks visibility for every viewer; the lead owner skips the extra horse row, and other viewers run the remaining checks together. Horse-card `sire`/`dam`/`damSire` stay. No migration. pm2 stays fork mode, 1 instance.

To roll this back, revert the squash-merge, or deploy `720539d`. Rollback SHA: `720539d`.

# Challenge, My racing, and Team tasks read speed

Pre-merge `main` is `5b80f91`. `GET /api/challenge/my-barn` ranks every division from one shared standings load. Leaderboard, pool-summary, slots, config, my-barn, and payout-ledger reuse short in-process reads, and concurrent Challenge page calls share the same ranking and slot tables. Virtual Stayblz list counts and community stats read only the listed horses. Team tasks board counts can use `team_task_board_counts` and keep a 15s per-person cache that writes drop. Migration `migrations/202612310004_challenge_racing_tasks_speed.sql` is additive and is not applied by deploy. Pair: `migrations/202612310004_challenge_racing_tasks_speed.down.sql`. The API keeps the previous query path until that file is applied. pm2 stays fork mode, 1 instance.

To roll this back, revert the squash-merge, or deploy `5b80f91`. If the migration was applied, run the down file after the code is no longer deployed. Rollback SHA: `5b80f91`.

# Chunk 4 Account, Updates, and Admin read speed


Pre-merge `main` is `a74b3cc`. `GET /api/updates` loads the feed and reaction counts in one helper when `list_site_updates_with_reactions` is on the database, and still uses the previous two calls until then. Guest and signed-in feeds stay cached separately. `GET /api/alerts/prefs` and `GET /api/my-racing/preferences` reuse a 20s per-person answer and drop it on save. Admin racing, accounts, stables, care queues, and breeding-agent queues reuse a 15s read cache that writes drop. `/api/admin/accounts` loads MFA beside the directory. Admin role checks stay. Migration `migrations/202612310002_chunk4_read_speed.sql` is additive and is not applied by deploy. Pair: `migrations/202612310002_chunk4_read_speed.down.sql`. pm2 stays fork mode, 1 instance.

To roll this back, revert the squash-merge, or deploy `a74b3cc`. If the migration was applied, run the down file after the code is no longer deployed. Rollback SHA: `a74b3cc`.

# Chunk 2 Challenge, shell, media, and horse-list speed

Pre-merge `main` is `d2a3d2e`. Challenge public reads share one ranking load and a 20s cache. Payout ledger lookups are batched. Feature flags, assistant reminders, horse photos, Virtual Stayblz, and people-horse lists reuse short caches. Horse photos send `ETag`. No migration. pm2 stays fork mode with 1 instance.

To roll this back, revert the squash-merge, or deploy `d2a3d2e`. Rollback SHA: `d2a3d2e`.

# Claim Game verified exact-horse photos

Pre-merge `main` is `6e07978b1c341a34cbc4aaf00783d9ae96ec71f0`. `#397` landed as `2e97e51d83168011c8f0431ec5ae96444ab656df`; `#393` then moved `main` to `6e07978`. `GET /api/claim-game/picks` serializes a stored `photo` (`url`, `credit`, `sourceUrl`, `sourceType`, `verifiedMatch`) or `null`. Photos come from one bulk stored-photo read of `horse_verified_photos`, non-private `owner_horses` covers, and `auction_hip_index.page_image_url` only when registered name and sire/dam both match. `/picks` does not call America's Best Racing, Wikimedia, or any other external photo host. A background enricher may persist verified ABR or Commons matches after the board is built. Public horse profiles also read `horse_verified_photos`. Migration `migrations/202612300009_horse_verified_photos.sql` is already applied in Supabase and is left unchanged. Pair: `migrations/202612300009_horse_verified_photos.down.sql`. pm2 stays fork mode with 1 instance.

To roll this back, revert the squash-merge, or deploy `6e07978b1c341a34cbc4aaf00783d9ae96ec71f0`. If the photo table must be removed after that code is no longer deployed, run `migrations/202612300009_horse_verified_photos.down.sql`. Rollback SHA: `6e07978b1c341a34cbc4aaf00783d9ae96ec71f0`.

# Reproduction and foaling management

Staff routes at `/api/workspace/reproduction` and public share reads at `/api/reproduction/share/:token`. Migration `migrations/202612310001_reproduction.sql` is additive and is not applied by deploy. Pair: `migrations/202612310001_reproduction.down.sql`. `FEATURE_REPRODUCTION` unset means on. After a squash-merge, revert that squash commit. If the migration was applied, run Actions → "Apply reproduction migration" with `direction=rollback` after the code is reverted.

# Own archive stats and saved-first meeting flags

Pre-merge `main` is `f5b58d8b9196ba7b12aa4fdc9e060a12147f9b28`. Search, `/older`, jockey and trainer stats, runner career, and track bias count final starts from `results_archive_races` before FormFav. Saved-first meetings keep `stale: false` when Stayblz chose a stored copy and FormFav is healthy. No migration. pm2 stays fork mode with 1 instance.

To roll this back, revert the squash-merge, or deploy `f5b58d8b9196ba7b12aa4fdc9e060a12147f9b28`. Rollback SHA: `f5b58d8b9196ba7b12aa4fdc9e060a12147f9b28`.

# 10-minute pre-race push notifications

Pre-merge `main` is `014899a929311dfb48d19dc7c449e2886c190425`. Personal `pre_race_followed` alerts fire about 10 minutes before a followed or Virtual Stayblz horse races. Community `pre_race_community` alerts tell other members, at most 3 per person per day. Flags `ALERT_PRE_RACE` and `ALERT_PRE_RACE_BROADCAST` stay off until set to `on`. Migration `migrations/202612300008_pre_race_alerts.sql` is additive and is not applied by deploy. Pair: `migrations/202612300008_pre_race_alerts.down.sql`. Apply by hand with Actions → "Apply pre-race alerts migration". Toggle the flags by hand with Actions → "Toggle pre-race alerts". pm2 stays fork mode with 1 instance.

To roll this back, revert the squash-merge, or deploy `014899a929311dfb48d19dc7c449e2886c190425`. If the migration was applied, run that workflow with `direction=rollback` after the code is no longer deployed. Rollback SHA: `014899a929311dfb48d19dc7c449e2886c190425`.


# Stayblz AI Loop 2 polish

Pre-merge `main` is `d43c73cb65e85bf8bc5ca00941727f9d3886bd14`. Standard `/api/ai/assistant/chat` and `/chat/stream` turns use a stronger Markdown prompt. Q&A replies omit unsolicited navigation chips. Multi-barn barn actions return `choices`. Confirm cards persist `confirmed` / `canceled` on the existing assistant message payload. No migration. pm2 stays fork mode with 1 instance.

To roll this back, revert the squash-merge, or deploy `d43c73cb65e85bf8bc5ca00941727f9d3886bd14`. Rollback SHA: `d43c73cb65e85bf8bc5ca00941727f9d3886bd14`.

# Claim Game card scoring, stud fees, and commercial value

Pre-merge `main` is `a0b603ec1c5c1b022095332ed858868d68fb5aa9`. The task started from `8dca1723952e10adc2712585aabd3d1420328344`; `#395`, `#394`, and `#349` landed on `main` before this branch was rebased. `GET /api/claim-game/picks` now serializes stored black-type flags, a stakes-grade scale, 2027/2026 sire stud fees, one 0–100 overall score with an 8-factor breakdown, What's Good / Watch-Outs, and a rule-based commercial value estimate. Stud fees and career starts are bulk-loaded during board build and cached on the pick card. `/picks` does not look those tables up per horse. No migration. pm2 stays fork mode with 1 instance.

To roll this back, revert the squash-merge, or deploy `a0b603ec1c5c1b022095332ed858868d68fb5aa9`. Rollback SHA: `a0b603ec1c5c1b022095332ed858868d68fb5aa9`. Task-start `main` was `8dca1723952e10adc2712585aabd3d1420328344`.

# Horse race result alerts (SB-077)

Pre-merge `main` is `d995808502a3202df10e62285d1350aecde6710e`. Stored FormFav `/results/meeting` copies refresh on race day while races are still open, finish alerts also fire from `results_archive_races`, race-day cards poll every 3 minutes, and the result window is 5 days. No migration. pm2 stays fork mode with 1 instance.

To roll this back, revert the squash-merge, or deploy `d995808502a3202df10e62285d1350aecde6710e`. Rollback SHA: `d995808502a3202df10e62285d1350aecde6710e`.

# Claim Game My Targets status and cold board wait

Pre-merge `main` is `8dca1723952e10adc2712585aabd3d1420328344`. `PATCH /api/claim-game/scout-briefs/:id` accepts a My Targets horse key and stores status on that member's watchlist when the horse has no value-report row. Claim Game board and picks no longer wait on posted-result refresh. Migration `migrations/202612300007_claim_game_watch_status.sql` adds `claim_game_watchlist.review_status`. Pair: `migrations/202612300007_claim_game_watch_status.down.sql`. Deploy does not apply it. Until it is applied, a watched horse with no value row still 404s on status change, and the board still loads. pm2 stays fork mode with 1 instance.

To roll this back, revert the squash-merge, or deploy `8dca1723952e10adc2712585aabd3d1420328344`. If the migration was applied, run `migrations/202612300007_claim_game_watch_status.down.sql` after that code is no longer deployed. Rollback SHA: `8dca1723952e10adc2712585aabd3d1420328344`.

# Instant email/password signup

Pre-merge `main` is `020abe52c40574c50a6b707cce46b11d2b639255`. `POST /api/auth/signup` starts a cookie session when Supabase returns a live confirmed session, and still answers `202` `{ requiresVerification: true }` while Confirm email is on or the address is already taken. No migration. pm2 stays fork mode with 1 instance.

To roll this back, revert the squash-merge, or deploy `020abe52c40574c50a6b707cce46b11d2b639255`. Rollback SHA: `020abe52c40574c50a6b707cce46b11d2b639255`.


# Morning speed check: cold public search and Claim Game board

Pre-merge `main` is `b74f28620c793141c1d531cc40f011c82f321b08`. Cold public horse search overlaps racing and catalog reads, skips empty catalog-search scans, and stops near 3.5s. A warm signed-in Claim Game board reuses a 20s presented answer. No migration. pm2 stays fork mode with 1 instance.

To roll this back, revert the squash-merge, or deploy `b74f28620c793141c1d531cc40f011c82f321b08`. Rollback SHA: `b74f28620c793141c1d531cc40f011c82f321b08`.

# Cold race-watch history budget (SB-070)

Pre-merge `main` is `7f564bdf08f2`. Cold `GET /api/my-racing/race-watch` waits at most about 700ms for `formfav_history_horse` fills, then answers with upcoming entries and already-known starts. Skipped history fills continue in the background. No migration. pm2 stays fork mode with 1 instance.

To roll this back, revert the squash-merge, or deploy `7f564bdf08f2`. Rollback SHA: `7f564bdf08f2`.
# Challenge QA: my-slots, pool-summary count, catalog horses (SB-069, SB-070, SB-072)

`GET /api/challenge/my-slots` returns only the signed-in caller's stallion program slots. `GET /api/challenge/pool-summary` adds `activeNominatedHorses`. Nomination catalog horses drop placeholder names, dedupe case-insensitively, and sort A–Z. No migration. Stripe stays test-mode only. After a squash-merge, revert that squash commit.

# Cold dashboard and Claim Game burst (SB-054)

Pre-merge `main` is `73e16c7`. A warm Claim Game board no longer re-parses the snapshot file on every picks read. A stale board rebuild runs as background PostgREST work. `GET /api/claim-game/preferences` uses the cached Claim Game status beside scout rules. Racing overview answers inside 6.5s and warms after boot. No migration. pm2 stays fork mode with 1 instance.

To roll this back, revert the squash-merge, or deploy `73e16c7`.
# Claim Game trainer cards and track-trainer ranking

`GET /api/claim-game/trainer-card?trainer=&track=` returns a compact trainer card for Claim Game. `GET /api/claim-game/picks` and `GET /api/claim-game/board` add optional trainer track stats and Stayblz match fields. `GET /api/claim-game/track-trainers?track=` still returns `name`, `phone`, `email`, `website`, and `contactOnFile`, and now also returns `trackStats`, Stayblz match fields, `stayblzActiveCount`, with Stayblz-active trainers first and the rest ranked by stored claiming and track stats. No migration. After a squash-merge, revert that squash commit.

# Claim Game My Targets horse snapshot

Pre-merge `main` is `b2f70ef`. `GET /api/claim-game/targets` and `GET /api/claim-game/watchlist` hydrate each saved target with the stored horse snapshot the My Targets card reads, including `stayblzProfileUrl`. `/watchlist` stays in place. No migration. After a squash-merge, revert that squash commit.

# Public horse cold load

Pre-merge `main` is `b2f70ef03c5f8e40f4ee248738ebd00c643de9bb`. Uncached `GET /api/public/horses/:id/share` and `GET /api/public/racing-horses/history` return stored starts, facts, and claim rows without waiting on Sporting Life, FormFav, profile fill, or posted-result warm-up. Background fill still sets `historyRefreshing` and `profileRefreshing`. No migration. pm2 stays fork mode with 1 instance.

To roll this back, deploy `b2f70ef03c5f8e40f4ee248738ebd00c643de9bb`.

# Claim Game day windows and relative value

`GET /api/claim-game/picks` accepts optional `window=today|tomorrow|week`. Omitting `window` keeps the current rolling week. The response adds window counts, evaluated racing dates, `nextActiveRacingDate`, and pool-relative `percentile` / `valueTier` fields on each pick. No migration. After a squash-merge, revert that squash commit.

# Dashboard unread, proactive, and picks reads

Pre-merge `main` is `3ad8808`. `GET /api/messages/unread` can answer from the saved per-person count without waiting on delivery marks. `GET /api/ai/assistant/proactive` keeps a 45s per-person answer and short-circuits when assistant tables are missing. `GET /api/claim-game/picks` overlaps status, scout rules, and the board. No migration. pm2 stays fork mode with 1 instance.

To roll this back, revert the squash-merge, or deploy `3ad8808`.

# Challenge optional Equibase sire ID

`POST /api/challenge/nominate` stallion-slot enrollment requires `stallionName`. `equibaseSireId` is optional. A blank ID is matched by name from Stayblz stallion or racing records, or stored as `pending:<slug>`. No migration. After a squash-merge, revert that squash commit.

# Challenge QH and TB breeds

`GET /api/challenge/leaderboard`, `GET /api/challenge/pool-summary`, and `GET /api/challenge/slots` accept optional `breed=QH` or `breed=TB`. Nominations and stallion slots store `breed` (`QH` or `TB`, default `QH`). Migration `migrations/202612300005_challenge_breeds.sql` is additive and is not applied by deploy. Pair: `migrations/202612300005_challenge_breeds.down.sql`. Until it is applied, reads treat every Challenge horse and stallion as `QH`. After a squash-merge, revert that squash commit. If the migration was applied, run Actions → "Apply Challenge migrations" with `direction=rollback` after the code is reverted.

# Challenge horse profile optional miss

`GET /api/challenge/horses/:horseId` still answers `404` when the horse is not nominated. Pass `optional=1` or `optional=true` and a miss is `200` `{ nominated: false, horseId, quarter }`. A nominated horse includes `nominated: true` on the existing profile. No migration. After a squash-merge, revert that squash commit.

# Meetings, picks, and growth events after #367

Pre-merge `main` is `9ed75881755980b414517f48b1eabe6141265f4f`. Cold `GET /api/stayblz-data/formfav/meetings` returns a stored catalog or archive copy without waiting on a live FormFav refresh. Sibling-race pre-warm yields to open HTTP requests. Claim Game picks keep a short per-person answer. A Getting Started view event does not drop the saved dashboard growth answer. No migration. pm2 stays fork mode with 1 instance.

To roll this back, revert the squash-merge, or deploy `9ed75881755980b414517f48b1eabe6141265f4f`.

# Billing authorizations

This lands on `main` with the Anna stack after `#334` (`eab34f55`). Migration `migrations/202612290028_billing_authorizations.sql` is not applied by deploy. Pair: `migrations/202612290028_billing_authorizations.down.sql`. Actions → "Apply Anna migrations" applies `021` through `028`, or rolls them back in reverse. After a squash-merge, revert that squash commit. If the migration was applied, run that workflow with `direction=rollback` after the code is reverted. `GET /api/billing/consents` returns `{ consents: [] }` until `028` is applied.

# Anna setup extras

Pre-merge parent is the owner-side Anna branch. Hidden unless `FEATURE_BARN_ASSISTANT` is exactly `on`. No migration. After a squash-merge, revert that squash commit.

# Owner-side Anna

Pre-merge parent is the owner statements branch. Hidden unless `FEATURE_BARN_ASSISTANT` is exactly `on`. No migration. After a squash-merge, revert that squash commit.

# Owner statements

Pre-merge parent is the late-fee branch. Hidden unless `FEATURE_BARN_ASSISTANT` is exactly `on`. No migration. After a squash-merge, revert that squash commit.

# Late fees

Pre-merge parent is the pass-through branch. Hidden unless `FEATURE_BARN_ASSISTANT` is exactly `on`. Migration `migrations/202612290027_barn_late_fees.sql` is not applied by deploy. Pair: `migrations/202612290027_barn_late_fees.down.sql`. Actions → "Apply Anna migrations" applies `021` through `027`, or rolls them back in reverse. After a squash-merge, revert that squash commit. If the migration was applied, run that workflow with `direction=rollback` after the code is reverted.

# Pass-through receipts

Pre-merge parent is the day-rate branch. Hidden unless `FEATURE_BARN_ASSISTANT` is exactly `on`. Migration `migrations/202612290026_barn_passthrough.sql` is not applied by deploy. Pair: `migrations/202612290026_barn_passthrough.down.sql`. Actions → "Apply Anna migrations" applies `021` through `026`, or rolls them back in reverse. After a squash-merge, revert that squash commit. If the migration was applied, run that workflow with `direction=rollback` after the code is reverted.

# Day-rate billing

Pre-merge parent is the QuickBooks import branch. Hidden unless `FEATURE_BARN_ASSISTANT` is exactly `on`. Migration `migrations/202612290025_barn_day_rates.sql` is not applied by deploy. Pair: `migrations/202612290025_barn_day_rates.down.sql`. Actions → "Apply Anna migrations" applies `021` through `025`, or rolls them back in reverse. After a squash-merge, revert that squash commit. If the migration was applied, run that workflow with `direction=rollback` after the code is reverted.

# QuickBooks import

Pre-merge parent is the Anna setup branch. Flag `FEATURE_QUICKBOOKS_IMPORT` stays off. Migration `migrations/202612290024_quickbooks_import.sql` is not applied by deploy. Pair: `migrations/202612290024_quickbooks_import.down.sql`. Actions → "Apply Anna migrations" applies `021` through `024`, or rolls them back in reverse. After a squash-merge, revert that squash commit. If the migration was applied, run that workflow with `direction=rollback` after the code is reverted.

# Anna barn setup

Migration `migrations/202612290023_barn_assistant_setup.sql` is not applied by deploy. Pair: `migrations/202612290023_barn_assistant_setup.down.sql`. Actions → "Apply Anna migrations" applies `021` through `023`, or rolls them back in reverse. After a squash-merge, revert that squash commit. If the migration was applied, run that workflow with `direction=rollback` after the code is reverted.

# Anna pricing and partner-share copy

No migration. Prices come from env. After a squash-merge, revert that squash commit.

# Anna nomination reminders

Pre-merge parent is the Anna schedules branch. No migration. After a squash-merge, revert that squash commit. Leave `FEATURE_BARN_ASSISTANT` off.

# Anna monthly billing schedules

Pre-merge parent is the Anna core branch. Migration `migrations/202612290022_barn_assistant_schedules.sql` is not applied by deploy. Pair: `migrations/202612290022_barn_assistant_schedules.down.sql`. Actions → "Apply Anna migrations" applies `021` then `022`, or rolls them back in reverse. After a squash-merge, revert that squash commit. If the migration was applied, run that workflow with `direction=rollback` after the code is reverted.

# Anna Barn Office assistant

Pre-merge `main` is `5be107daa0350532c621c150a19becd9085dd4c2`. Anna stays off unless `FEATURE_BARN_ASSISTANT` is exactly `on`. Migration `migrations/202612290021_barn_assistant.sql` is not applied by deploy. Pair: `migrations/202612290021_barn_assistant.down.sql`. Actions → "Apply Anna migrations" can apply or roll back that file by hand. Adding the workflow does not change the database. Do not apply it until asked.

To roll this back, revert the squash-merge, or deploy `5be107daa0350532c621c150a19becd9085dd4c2`. If the migration was applied, run the same workflow with `direction=rollback` after the code is reverted. Leave the flag off.

# Meetings load timeout

Pre-merge `main` is `a449dd9cce5f1777fe7d5d3f5f8f3f65dd0e2c45`. `GET /api/stayblz-data/formfav/meetings` reads stored catalog and archive meetings in a few queries, returns that copy if a live refresh is still running after 6s, and keeps purse fill and entries-ahead inside a short budget. `GET /people` still answers while the index is building. No migration. pm2 stays fork mode with 1 instance.

To roll this back, deploy `a449dd9cce5f1777fe7d5d3f5f8f3f65dd0e2c45`.

# Apply fee migrations 019 and 020

Pre-merge `main` is `7b0c2a22221ea490fa2c06b2fd6c20087b318442`. Actions → "Apply fee migrations 019+020" applies `202612290019` then `202612290020`, or with `direction=rollback` runs `020.down` then `019.down`. It does not run on push. Adding the workflow does not change the database.

To undo an apply, run the same workflow with `direction=rollback`, then revert the fee code if that code is still deployed. The rollback SHA for the fee code is `1cee9b62`.

# Update server env workflow

Pre-merge `main` is `86c1509578fbc18f4d553dbb8c805c6233a2d4ea`. Actions → "Update server env" can upsert selected API settings on EC2, including the approved exact-`on` flags. A blank input leaves that key untouched. It does not run on push. Adding the workflow does not change the server.

To undo a settings write, run Actions → "Update server env" again and set `rollback_backup` to the `.env.bak-<UTC>` path the earlier run printed. That restores the file, reloads pm2, and checks `/api/health`. To remove the workflow itself, revert this change and deploy. No migration.

# Stripe key permission status

Pre-merge `main` is `9580ecceeba32fa4a4651017cc92ce873cb8c543`. A Stripe key permission refusal on barn payment setup answers HTTP 424 `stripe_key_permission` instead of 503. The body and code stay the same. No migration.

To roll this back, deploy `9580ecceeba32fa4a4651017cc92ce873cb8c543`.

# Person stats and names

Pre-merge `main` is `af1a9dfe20428d92a7c5af8b6efb52fa10205337`. Person career counts include Stayblz history, placeholder jockeys are omitted, and comma suffixes merge. No migration.

# Person career track names

Pre-merge `main` is `0d04342cdf23e19e99cbe4950d9ba9c24f1f7bd4`. Jockey and trainer career-by-track rows use one display name per track. No migration.

# Meetings country filter

Pre-merge `main` is `05cd853ca7afa7164eb1e64215801fb83ad8b85f`. `GET /api/stayblz-data/formfav/meetings?countries=ca` returns only Canada meetings. No migration.

# Your horses 30-day record

Pre-merge `main` is `8e66a7dc66491d3da6b935e091e2214b7b3090d7`. History runs inside the 30-day window count on the dashboard record. No migration.

To roll this back, deploy `8e66a7dc66491d3da6b935e091e2214b7b3090d7`.

# Hip analysis payment method

Pre-merge `main` is `0c9cac9cd2df114f7fc95130dc9069a8fd86ffb1`. `GET /api/ai/hip-analysis/payment-method` returns the saved card instead of `hip_job_missing`. No migration.

# Dashboard race-data first load

Pre-merge `main` is `89ad2ac9365384380dcf2900cf7f026f58e96861`. The first race-data load finishes or returns `503` instead of staying on `building`. No migration.

To roll this back, deploy `89ad2ac9365384380dcf2900cf7f026f58e96861`.

# Client invite token check

Pre-merge `main` is `54ef894cec91e0457000c8985a88842f24bf5f2e`. `GET /api/public/client-invites/:token` reports `valid`, `used`, or `invalid` without extra personal data. No migration.

To roll this back, deploy `54ef894cec91e0457000c8985a88842f24bf5f2e`.


# Unread and paddock alert polls

Pre-merge `main` is `7e790d0a2f676a3df72be3c5582d2a8dfa13ad0d`. `GET /api/messages/unread` and `GET /api/paddock/alerts` wait at most 8 seconds and answer `200`. No migration.

To roll this back, deploy `7e790d0a2f676a3df72be3c5582d2a8dfa13ad0d`.


# Stallion by-name lookup

Pre-merge `main` is `644c14f14e208890baf37a06f97b6051a34f8c4a`. `GET /api/public/stallions/by-name?name=` finds a published stallion by exact name after a country suffix. A miss stays `200` with `listed: false`. Existing stallion id pages are unchanged. No migration. No feature-flag change.

To roll this back, deploy `644c14f14e208890baf37a06f97b6051a34f8c4a`.

# Card fee, platform fee, and barn disputes

Pre-merge `main` is `cb20f6829444b1b176d03127f6ac17d6ecb786c1`. A credit-card barn payment can add a capped card processing fee. Debit, prepaid, ACH, CT, and MA are not surcharged. The barn still pays Stayblz 1%, and `application_fee_amount` also covers the Stripe fee so Stayblz is not out of pocket. A refund reverses the transfer and returns only the Stayblz fee. `charge.dispute.created` is treated as funds withdrawn, so the barn transfer is reversed and the dispute fee is recovered. The invoice response shows `Disputed` and the evidence deadline. The client is not messaged.

Migrations `202612290019_refund_platform_fee.sql` and `202612290020_card_surcharge.sql` are not applied by deploy. Until Jason applies `020`, the API charges the invoice amount only and the barn absorbs the Stripe fee. Undo with the matching `.down.sql` files.

The `/pay` page still has to show the fee before confirm. Spec: `docs/pay-card-fee-frontend.md`.

To roll this back, deploy `cb20f6829444b1b176d03127f6ac17d6ecb786c1`.

# Barn platform fee

Pre-merge `main` is `cb20f6829444b1b176d03127f6ac17d6ecb786c1`. A barn invoice card or bank payment takes Stayblz's fee from the barn: default 1% (`STAYBLZ_PLATFORM_FEE_BPS=100`), with optional min and max. The client pays the invoice amount. The PaymentIntent is a destination charge with `transfer_data.destination` and `application_fee_amount`, and metadata `stayblz_fee_cents` and `fee_bps`. A refund uses `reverse_transfer` and `refund_application_fee`. Payment responses include `fee`, `net`, `feeCents`, and `netCents`.

Migration `migrations/202612290019_refund_platform_fee.sql` is not applied by deploy. Until Jason applies it, Stayblz books still keep the fee on a refund even though Stripe returns it. Undo that SQL with `migrations/202612290019_refund_platform_fee.down.sql`.

To roll this back, deploy `cb20f6829444b1b176d03127f6ac17d6ecb786c1`.

# Stallion directory sync dry run

Pre-merge `main` is `e42b9c88db8be86ef2a77d57f9341d486b7969b5`. `npm run stallions:sync` reads the public Stayblz stallion directory and, with `--file`, compares a local permissioned roster. It does not fetch BloodHorse or Stallion e-Search, and it does not write stallions. No migration.

To roll this back, deploy `e42b9c88db8be86ef2a77d57f9341d486b7969b5`.

# FormFav horse lookup for upcoming entries

Pre-merge `main` is `1e4cd12bfc7b640ea5b5c4de75e85b025093b69e`. `GET /api/stayblz-data/formfav/horse` still reads the FormFav window and Stayblz race history first. When those miss, it matches a trailing state or country suffix such as `(KY)` and then reads stored entries-ahead cards, FormFav entries, career starts, and horse rows. A horse that is only entered, with no finished start on file, returns `200` with that entry and `starts: 0`. A race purse is never copied into horse earnings. Unknown names stay `404`. No migration. No feature-flag change.

To roll this back, deploy `1e4cd12bfc7b640ea5b5c4de75e85b025093b69e`.

# Community horse profile flag

Pre-merge `main` is `0e7b5c56129cebd9c9b8c770304e5dba6de18381`. The signed-in community horse profile stays off unless `FEATURE_COMMUNITY_HORSE_PROFILE_1223` is exactly `on`. Missing, empty, `ON`, `true`, or any other value leaves it off. `GET /api/features` then reports `communityHorseProfile1223` as the exact string `"on"` or `"off"`. The website turns the profile on only for `"on"`. Boolean `true` stays off. No migration.

This change does not run the toggle workflow and does not flip the flag. After this API is live, turn the flag on or off by hand with Actions → "Toggle community horse profile" (`.github/workflows/toggle-community-horse-profile.yml`). Choose `state=on` or `state=off`. The default is `off`. The workflow runs only when started by hand. It copies `.env` first, changes only that flag, reloads pm2, and fails unless both localhost and public `GET /api/features` then report the chosen state.

To turn the profile off, run that workflow with `state=off`, or set `FEATURE_COMMUNITY_HORSE_PROFILE_1223` to `off` and reload. To roll this API change back, deploy `0e7b5c56129cebd9c9b8c770304e5dba6de18381`.

# Community horse earnings, share routing, and public horse facts

Pre-merge `main` is `f481f400d3bd37aaf468114b957e6cef227b125b`. Community horse stats count each stored start once, even when racing-data rows overlap. A signed-in member who can see a linked community horse opens `/community/horses/<uuid>` from search or a race-data share; signed-out shares stay on `/h/`. Public history and share cards add stored public facts and leave missing values null. A race purse is never used as that horse's earnings. No migration.

To roll this back, deploy `f481f400d3bd37aaf468114b957e6cef227b125b`.

# Upcoming-entry horse search


This search stays off unless `FEATURE_SEARCH_UPCOMING_ENTRIES_1223` is exactly `on`. While off, `GET /api/search/upcoming-entries` is 404 and the older-horse search keeps its earlier partial-match stop. Migrations `migrations/202612290015_search_upcoming_entries.sql` and `migrations/202612290016_stayblz_horses.sql` are not applied by deploy. Search still answers without those indexes or the horse table.

A timeout still returns `200` with whatever local hits finished and `partial: true`. It does not return `503`. Completed local hits are kept. Migration `migrations/202612290017_search_name_trgm.sql` is additive and is not applied by deploy. Drop those indexes only with `migrations/202612290017_search_name_trgm.down.sql`.

To roll the timeout and latency fix back, deploy `1a26439fe5a9`. To turn the search off, run Actions → "Turn off upcoming-entry search", or leave `FEATURE_SEARCH_UPCOMING_ENTRIES_1223` unset or `off`, then deploy `30985a13432a`. Drop the name indexes only with `migrations/202612290015_search_upcoming_entries.down.sql`, and drop `stayblz_horses` only with `migrations/202612290016_stayblz_horses.down.sql`, after that API is gone.

# Horse page chart cache horse fields

Live `main` is `3be72059ab93`. `GET /api/public/racing-horses/history/chart` now caches finish order, times, and other race-level fields by race, then fills `horseName`, `finishPosition`, and the `horse` line from the requested horse. Older cache rows that stored the first horse under the race key are ignored for those horse fields. `historyRefreshing` clears when Sporting Life refresh finishes or times out. A chart without a full finish order returns `Chart unavailable.` No migration.

To roll this chart-cache fix back, deploy `3be72059ab93`. The full horse-page revert is PR #283 and stays unmerged unless that fallback is chosen. The pre-#282 live version was `df09189dd311`.

# Horse page career history, sex, and in-app charts

Pre-merge `main` is `df09189`. Horse-page career, sex, and in-app charts stay off unless `FEATURE_HORSE_PAGE_HISTORY_1223` is exactly `on`. While off, history, share, and features stay on the current answers and the chart route is 404. While on, history adds sex, FormFav career totals, and per-race chart fields, share cards use career starts, and `GET /api/public/racing-horses/history/chart` returns one race chart. Migration `migrations/202612290014_horse_page_charts.sql` is not applied by deploy. Apply it with Actions → "Apply horse page charts migration". Until it is applied, charts still answer from stored results and FormFav, and the cache write is skipped.

To roll this back, leave `FEATURE_HORSE_PAGE_HISTORY_1223` unset or set it to `off`, then deploy `df09189`. If the migration was applied, drop the chart cache only with `migrations/202612290014_horse_page_charts.down.sql` after that API is gone.

# Marketplace Facebook share cards and public photo caching

Pre-merge `main` is `a82c3d13da89f6ac54004cfe277fdb4d9fd29172`. `GET /api/share/marketplace/:id` puts a stored asking price in the Open Graph title, adds image alt, secure URL, and known dimensions, returns `200` HTML to social crawlers, and `302`s a human browser to `https://stayblz-app.com/marketplace/:id`. Public listing photos send `Cache-Control: public, max-age=3600`. Photos of inactive-seller listings stay 404. No migration.

To roll this back, deploy `a82c3d13da89f6ac54004cfe277fdb4d9fd29172`.

# Stayblz AI listing form fields and Feed draft speed

Pre-merge `main` is `efbcecd6435d2252d40cf8e0a4fa65c237a91eb4`. `POST /api/ai/listing` reads flat and nested Marketplace form fields, overlays them on a visible horse record, and writes a draft from those facts. Feed drafts use a fast Gemini call with thinking off and stop at 12 seconds. `POST /api/ai/feed-draft` is the same writer. No migration.

To roll this back, deploy `efbcecd6435d2252d40cf8e0a4fa65c237a91eb4`.

# Marketplace catalog and 1-click seller enhancement

Pre-merge `main` is `3e0279e8005c3d09b17305dfa734cfe1d08ea6f5`. Signed-in sellers can prefill a listing from an owned horse at `GET /api/marketplace/prefill/:horseId` or `GET /api/marketplace/prefill-horse/:horseId` and enhance a draft at `POST /api/marketplace/enhance`. Public listing and share cards add stored pedigree, race record, videos, breeding status, and papers badges. Private files, seller contact, and account ids stay off those answers. Migration `migrations/202612290013_marketplace_catalog.sql` is not applied by deploy. Apply it with Actions → "Apply Marketplace catalog migration". Until it is applied, listings still save and read without the new columns.

To roll this back, deploy `3e0279e8005c3d09b17305dfa734cfe1d08ea6f5`. If the migration was applied, drop the catalog columns only with `migrations/202612290013_marketplace_catalog.down.sql` after that API is gone.

# Auction sale and hip page read speed

Pre-merge `main` is `213a802984a06792c6970acc5ff314db6661cc55`. `GET /api/auction/sales/:id` and `GET /api/auction/sales/:id/hips` coalesce identical reads, cache every hip page, and drop those caches after a catalog write. The hip list still returns the same fields. No migration.

To roll this back, deploy `213a802984a06792c6970acc5ff314db6661cc55`.

# Horse profile sale catalog match confirm, dismiss, and linking

Pre-merge `main` on 2026-12-23 was `f148f2dc55408fa06dd5d112c13478d4a9fd778e`. Confirming a catalog hip now checks that the caller owns that horse id, or is an admin or superadmin. `POST /api/catalog-hips/:id/confirm` still accepts `{ horseId }` and also `{ horseId, accept: false }` to dismiss. Horse-scoped routes are `POST /api/horses/:horseId/catalog-hips/:hipId/confirm`, `.../dismiss`, `.../unlink`, and `DELETE /api/horses/:horseId/catalog-hips/:hipId`. Dismissed hips stay out of active suggestions. The owner can read them in `dismissed`, or with `?includeDismissed=1`. A confirmed hip appears on `GET /api/horses/:id/catalog-pages` with the sale facts that are on file. Migration `migrations/202612290012_catalog_hip_suggestion_horse.sql` drops the racing-horse-only foreign key on `auction_hip_suggestions.horse_id` so a community horse id can be saved. Deploy does not apply it. Apply it with Actions → "Apply catalog hip suggestion horse migration". Until it is applied, confirming a racing horse still saves, and confirming a community horse fails in the database.

To roll this back, deploy `f148f2dc55408fa06dd5d112c13478d4a9fd778e`. If the migration was applied, restore the old foreign key only with `migrations/202612290012_catalog_hip_suggestion_horse.down.sql` after that API is gone, and only after any community-horse match rows are cleared.

# Stayblz AI listing description and Feed update timeout

Pre-merge `main` is `5e78e04a0880c1fce2349e6ac52f027569b00fff`. `POST /api/ai/listing` writes a 2 to 4 sentence Marketplace description, or a 2 to 3 sentence Feed update, from the facts given. A name-only model reply is replaced. The request stops at 25 seconds and still returns a grounded draft. No migration.

To roll this back, deploy `5e78e04a0880c1fce2349e6ac52f027569b00fff`.

# Marketplace Facebook Share Pack (Phase 1)

Pre-merge `main` is `fc1301f7fd1a032271197055447d4de5eea1afd7`. Signed-out visitors can read an active listing at `GET /api/public/marketplace/listings/:id`. `GET /api/share/marketplace/:id` returns Open Graph HTML for Facebook and other crawlers, then sends a person to `https://stayblz-app.com/marketplace/:id`. Seller email, phone, billing, documents, and account id stay off those answers. Browse, inquiries, saves, and edits stay signed in. No migration.

To roll this back, deploy `fc1301f7fd1a032271197055447d4de5eea1afd7`.

# Add Horse AI Fill About descriptions

Pre-merge `main` is `35c32ee358bc2bb2f5c2f08cbed684466a3c672c`. `POST /api/horses/ai-fill` keeps a verified About bio up to 1,200 characters. A longer bio is trimmed at a sentence or whole word, never mid-word. The prompt asks for a 2 to 4 sentence racing and pedigree write-up from verified facts only. The saved horse `description` column already allows 4,000 characters. No migration.

To roll this back, deploy `35c32ee358bc2bb2f5c2f08cbed684466a3c672c`. Leave `FEATURE_HORSE_AI_FILL` as it is unless the whole Add Horse AI Fill feature should be hidden.

# Stayblz AI listing and update writer

Pre-merge `main` is `054d457602128d30f8291a23fe463313c0c669cd`. `POST /api/ai/listing` keeps a visible horse's saved record and also uses typed `horse`, `sire`, and `dam` when those fields are sent. A missing or non-visible `horseId` falls back to the typed horse name. `kind: "update"` writes a Feed or owner update. Listing and Feed drafts stay within 2,000 characters. No migration.

To roll this back, deploy `054d457602128d30f8291a23fe463313c0c669cd`.

# Gemini career-history parser and retry

Pre-merge base is current `main`. `POST /api/public/racing-horses/history/backfill` keeps grounded Gemini starts whose public pages published date, track, and finish, including Sporting Life-style dates and summaries with no race number. A pre-fix `not_found` cache retries once after deploy. A lookup that stores no verified starts is not charged. No migration.

To roll this back, deploy the previous API. Cached `gemini_web` rows and `horse_career_gemini_state` stay in place. A rollback does not delete those rows.

# Add Horse Gemini AI Fill ungrounded JSON answers

Pre-merge `main` is `83ec5da60c86acf7cc01f6b6aaa987b15920d2c3`. `POST /api/horses/ai-fill` keeps a Gemini 200 profile when the horse name and sire match, even if `groundingMetadata` is missing. Grounding chunks are used only for the sources list. JSON arrays, snake_case keys, omitted name or sire, and speed ratings such as `(SI 103)` are read. A same-name horse with a different sire is still rejected. A discarded 200 logs model, candidate count, text length, finish reason, grounding counts, and the rejection reason. Actions → "Read horse AI Fill request logs" is read-only. No migration.

To roll this back, deploy the previous API. Leave `FEATURE_HORSE_AI_FILL` as it is unless the whole Add Horse AI Fill feature should be hidden.

# Add Horse Gemini AI Fill Quarter Horse matching

Pre-merge base is current `main`. `POST /api/horses/ai-fill` keeps a sire-matched Quarter Horse or Thoroughbred Gemini answer when the published name includes a speed rating, breed tag, or country suffix, and when web search ran even if grounding chunks have no https URL. Equibase `M` and `SOR` become Mare and Sorrel. A same-name horse with a different sire is still rejected. No migration.

To roll this back, deploy the previous API. Leave `FEATURE_HORSE_AI_FILL` as it is unless the whole Add Horse AI Fill feature should be hidden.

# Add Horse Gemini AI Fill parser, timeout, and billing

Pre-merge base is current `main`. `POST /api/horses/ai-fill` keeps a grounded Gemini answer when the horse identity matches after apostrophes and a trailing country or state suffix, including thought parts and nested JSON. The Gemini call is aborted at the configured timeout. A 400 on `thinkingConfig` retries once without thinking. A charge is recorded only when at least one extra verified field is returned. No migration.

To roll this back, deploy the previous API. Leave `FEATURE_HORSE_AI_FILL` as it is unless the whole Add Horse AI Fill feature should be hidden.

# Add Horse Gemini AI Fill

Pre-merge base is current `main`. Add Horse AI Fill stays off unless `FEATURE_HORSE_AI_FILL` is exactly `on`. While it is off, `GET /api/features` reports `horseAiFill: false` and `POST /api/horses/ai-fill` returns 404. When it is on, a signed-in member can fill Add Horse fields from a grounded Gemini Google Search lookup at the existing `$0.10` `horse_web_lookup` price. No migration.

To roll this back, leave `FEATURE_HORSE_AI_FILL` unset or set it to `off`, then deploy the previous API. No tables change.

# Public career race history Gemini fallback

Pre-merge base is current `main`. `GET /api/public/racing-horses/history` still merges FormFav and Sporting Life career starts, and now also serves cached `gemini_web` rows. Gemini runs only on signed-in `POST /api/public/racing-horses/history/backfill` after the `$0.10` horse web lookup card and approval. Migrations `migrations/202612290010_horse_career_starts.sql` and `migrations/202612290011_horse_career_gemini.sql` are not applied by deploy. Apply them with Actions → "Apply horse career starts migration".

To roll this back, deploy the previous API. If the Gemini migration was applied, drop those tables and extra columns only with `migrations/202612290011_horse_career_gemini.down.sql` after that API is gone.

# Public career race history

Pre-merge base is current `main`. `GET /api/public/racing-horses/history` merges cached Sporting Life career starts with stored FormFav, racing, and Stayblz TV rows. Migration `migrations/202612290010_horse_career_starts.sql` is not applied by deploy. Until it is applied, the route still returns the stored starts.

To roll this back, deploy the previous API. If the migration was applied, drop the cache tables only with `migrations/202612290010_horse_career_starts.down.sql` after that API is gone.

# Claim Game Top 20 Picks speed

Pre-merge `main` on 2026-12-22 was `f5e610a`. After a restart, Top 20 Picks can answer from `/tmp/stayblz-claim-board.json` while the shared board rebuilds. `GET /api/claim-game/picks` sends `Server-Timing: claim-picks`. Dam lines match Race Entries and no longer start with `Dam's record (Name):`. No migration.

To roll this back, deploy `f5e610a`. The snapshot file can be deleted.

# Admin account search, suspend, and delete

Pre-merge base is current `main`. Admins and superadmins can list and search `GET /api/admin/accounts?q=`, suspend or restore a member, and permanently delete a fake or unwanted member with `DELETE /api/admin/accounts/:id`. Nobody can change their own account or a superadmin. An admin cannot change another admin. Migration `migrations/202612290009_admin_account_management.sql` lets an admin call `set_account_status`, sets `auction_hip_suggestions.confirmed_by` to null when that account is deleted, and adds the checked cleanup functions. Deploy does not apply it. Until it is applied, an admin suspend still fails in the database, and delete falls back to clearing the same blocking rows through the service role.

To roll this back, deploy the previous API. If the migration was applied, restore the old superadmin-only `set_account_status` with `migrations/202612290009_admin_account_management.down.sql`.

# Analyze Hip free while Paid access is off

Pre-merge `main` on 2026-12-22 was `6720b24`. While `billing_settings.enforce_paywalls` is false, a signed-in member can run Analyze Hip and the other Stayblz AI tools with no card and no $19 approval. Turning Paid access on restores the card and consent gate.

To roll this back, deploy `6720b24`. No tables change.

# Claim Game walkthrough polish

Pre-merge base is current `main`. The Claim Game board keeps one runner when the same race lists a horse with and without a country suffix, lists each sire once, fills or clears black-type flags from stored stakes text, sanitizes Windows-1252 bytes, collapses repeated race text, and keeps sex/age stable from age. A refreshed board still answers from the last in-memory build while the next build runs. No migration.

To roll this back, deploy the previous API.

# Analyze Hip paywall

Pre-merge base is current `main`. The paywall stays off unless `FEATURE_HIP_AI_PAYWALL` is exactly `on`. Win-back stays off unless `FEATURE_PAYWALL_WINBACK` is exactly `on`. Prices are one set for every user: 99 cents a hip, 799 cents for a 10-hip pack, and 999 cents a month. Migrations `migrations/202612290007_hip_ai_paywall.sql` and `migrations/202612290008_hip_ai_checkout.sql` are not applied by deploy. To roll back, leave the flags off. Drop the tables only with the matching `.down.sql` after that API is gone.

# Claim Game board timeout and dam-name keys

Pre-merge base is current `main` (`79e2841`). The Claim Game board looks up stored facts with compact horse names, matches parenthetical dam suffixes in memory, and serves the shared board without waiting on black-type writes. Optional read indexes are `migrations/202612290006_claim_game_read_indexes.sql`. Deploy does not apply them.

To roll this back, deploy the previous API. If the indexes were applied, drop them only with `migrations/202612290006_claim_game_read_indexes.down.sql` after that API is gone.

# Billing go-live preview

This preview does not change the database. Catalog charges read `billing_settings.fees.card`. A live Stripe key is accepted for catalog pages only while `FEATURE_CATALOG_PAYWALL` is on. `GET /api/pay/processor` adds a readiness block that names whether each Stripe setting is present, and whether a key is test or live, without the value. Invoice JSON adds `livemode` from the invoice `test` flag.

To roll this back, deploy the previous API. Leave `BILLING_PROVIDER` and the Stripe keys as they are unless a separate go-live change set them. Dispute migration `202612120004` is not applied by this preview. Its down file stays `migrations/202612120004_billing_dispute_transfers.down.sql`, and only after `202612140004` is undone.

# Claim Game Gemini dam black type fill

Pre-merge base is current `main`. Unknown first dams can be looked up with Gemini Google Search and stored in `claim_game_pedigree_cache`. The extra cache columns are `migrations/202612290005_claim_game_dam_lookup.sql`. Deploy does not apply them. Actions → "Fill Claim Game dam black type with Gemini" applies the tables and fills. This change does not start that workflow.

To roll this back, deploy the previous API. If the columns were applied, drop them only with `migrations/202612290005_claim_game_dam_lookup.down.sql` after that API is gone.

# Claim Game black type fill and pedigree cache

Pre-merge base is current `main`. Stored finishes, stored FormFav recent starts, and PedigreeQuery fill own and first-dam black type. The cache table is `migrations/202612290004_claim_game_pedigree_cache.sql`. Deploy does not apply it. Actions → "Fill Claim Game black type" applies the tables and fills. This change does not start that workflow.

To roll this back, deploy the previous API. If the cache table was applied, drop it only with `migrations/202612290004_claim_game_pedigree_cache.down.sql` after that API is gone.

# Claim Game black type cataloguing rules

Pre-merge `main` on 2026-12-22 was `63be4df`. Stored finishes count as black type only for graded, Group, Listed, and qualifying North American open stakes. Turf Paradise links to `https://turfparadise.org/`. No migration. Stored black-type rows written under the old rule are not rewritten by deploy.

To roll this back, deploy `63be4df` and reload. No tables change.

# Claim Game black type from stored stakes finishes

Pre-merge `main` on 2026-12-22 was `e1bacc0`. The board reads stored FormFav and racing stakes finishes for own and first-dam black type, and an unknown stored black-type row no longer hides a result already on the entry. No migration.

To roll this back, deploy `e1bacc0` and reload. No tables change.

# Chat video transcode

Pre-merge `main` on 2026-12-22 was `7ecacbc`. Chat, team-task, and marketplace videos stay as uploaded unless `CHAT_VIDEO_TRANSCODE` is exactly `on`. When it is on, an iPhone-unsafe video is copied in the background to `<stored path>.play.mp4` as H.264 Main, level 4.1 or lower, yuv420p, at most 1080 on the short side, 30 fps max, AAC, `avc1`, and faststart. The original is served until that copy exists. A missing ffmpeg or a failed encode leaves the original and logs `[chat-video]`. No migration.

To roll this back, set `CHAT_VIDEO_TRANSCODE=off` and reload. The API then serves the original upload again. The `.play.mp4` copies can stay; they are ignored while the flag is off.

If the EC2 host has no `ffmpeg` on PATH, the API still uses the `ffmpeg-static` binary installed by `npm ci`. Install a system ffmpeg only if that bundled binary cannot run. This change does not install packages on the server.

# Alerts default on

Pre-merge `main` on 2026-12-22 was `9da44be5f16a`. Missing notification settings count as opted in for the bell, push, and email. SMS stays off until a verified phone opts in. An explicit off is not overwritten. Migration `migrations/202612290002_alerts_default_on.sql` was applied to production on 2026-12-22. The down file is `migrations/202612290002_alerts_default_on.down.sql`.

To roll this back, deploy `9da44be5f16a` and apply the down file only with approval. Saved preference rows stay as the member left them.

# Engagement alerts, last activity, and channel fallback

Pre-merge `main` on 2026-12-22 was `9da44be5f16a`. Engagement alerts add quiet hours, a daily push cap, bundling, last-activity tracking, win-back, and fallback email/SMS adapters that stay off without keys. Migration `migrations/202612290001_alert_engagement.sql` was applied to production on 2026-12-22. The down file is `migrations/202612290001_alert_engagement.down.sql`. Flags default on; set `ALERT_RULES=off` or a per-type `ALERT_*=off` and reload to stop a type. Email and SMS stay no-ops until their provider settings exist.

To roll this back, set `ALERT_SCHEDULER=off` and `ALERT_RULES=off`, deploy `9da44be5f16a`, and reload. Drop the new tables and `accounts` columns only after that deploy, and only with approval, using the down file.

# Gemini hip analysis

Pre-merge `main` on 2026-12-22 was `e1bacc0`. Analyze Hip with AI stays on the stored catalog, stallion fee, and sale comps unless `HIP_ANALYSIS_GEMINI` is exactly `on`. When it is on and `GEMINI_API_KEY` is set, `POST /api/ai/hip-analysis` and `POST /api/ai/sale-hip` ask Gemini (`GEMINI_HORSE_SEARCH_MODEL`, else `GEMINI_MODEL`, else `gemini-3.8-flash`) with Google Search grounding, cache the parsed answer in `hip_ai_analysis` for 7 days, and fall back to the stored-fact analysis if Gemini fails or the key is missing. The key stays in the `x-goog-api-key` header. Migration `migrations/202612290003_hip_ai_analysis.sql` is not applied by deploy. A missing table skips the database cache.

To roll this back, set `HIP_ANALYSIS_GEMINI` to `off` or deploy `e1bacc0` and reload. To remove the cache table, apply `migrations/202612290003_hip_ai_analysis.down.sql`.

# Claim Game upcoming starts and track trainers

Pre-merge `main` on 2026-12-22 was `dd3a9c3`. Meadowlands entries are dated from the `Racing Entries for …` line, not the page header. A start drops after its printed post. A harness clock with no AM/PM is that night card's PM time. With no post time, a posted chart drops the race. Track-trainer lists also read entries-ahead cards. No migration.

To roll this back, deploy `dd3a9c3` and reload. No tables change.

# Claim Game board paging and nationwide black type

Pre-merge `main` on 2026-12-22 was `7cf806c`. `GET /api/claim-game/board` defaults to 20 horses, sorts hottest claims first, and can filter by sire. Shorter date windows reuse the 14-day board. First-dam black type is read from catalog hips for the dam, and a background PedigreeQuery pass fills sex and black type for upcoming claiming runners. The in-memory entries board stays. Nothing new is required in the database.

To roll this back, deploy `7cf806c` and reload. No tables change.

# Claim Game board cache and in-memory entries

Pre-merge `main` on 2026-12-21 was `3ee4cff`. The Claim Game board reads entries-ahead cards from memory as well as `entries_ahead_cards`. When catalog entries are empty, it uses upcoming meetings already in the FormFav index. A board with no horses is not kept for the 10-minute stale window. Entries-ahead refresh and a FormFav capture that stores new race forms clear the board cache. The warm build does not query the watchlist without a user id. No migration.

To roll this back, deploy `3ee4cff` and reload. No tables change.

# Horse public info without a stable, and Gemini web search

Pre-merge `main` on 2026-12-21 was `d21424e`. An owner, co-owner, admin, or superadmin can call `POST /api/horses/lookup-public` and `POST /api/horses/:id/public-facts` with no stable selected. A blank `stableId` is ignored. Stable membership is checked only for a non-owner acting on a horse in that stable. Listing drafts follow the same rule. When `GEMINI_API_KEY` is set, horse web search uses Gemini Google Search grounding first and falls back to xAI `web_search` on `grok-4-fast-non-reasoning` (or `STAYBLZ_AI_WEB_SEARCH_MODEL`) when the chat model is `grok-3`. The Gemini key is not put in the URL. No migration.

To roll this back, deploy `d21424e` and reload. Remove `GEMINI_API_KEY` from `~/stayblz-backend/.env` only if that key should stop being used. No tables change.

# Stayblz Data Equibase parity

Pre-merge `main` on 2026-12-21 was `d21424e4d581664213cfc2ecafc46696a4508bef`. Entries for the same track and date collapse `Parx`, `Parx Racing`, and `PRX` into one meeting, shown as `Parx Racing`, and the FormFav slug stays `parx`. A meeting with no races is left out, so it cannot hide the card that has races. A Horse Racing Nation page without a Tracks heading does not delete cards already stored. Los Alamitos free programs are read through the entries horizon. A quarter horse program is not written over a thoroughbred card. Owner, breeder, equipment, scratches, and equipment changes are copied when a source publishes them. Horse Racing Nation charts keep track condition, margin, and weight, and do not use morning line as the final odds. Turf Archive charts keep call-by-call running lines and gain jockey, trainer, owner, and exotic pools from Horse Racing Nation when the chart omitted them. A track missing from the daily results index is read from that track's results page. Harness win, place, and show dividends from FormFav are kept. The landing rules for a 404, 400, or 422, parser version 2, and track timezones stay. Listing Writer and public horse facts stay. No migration.

To roll this back, deploy `d21424e4d581664213cfc2ecafc46696a4508bef` and reload. No tables change.

# Stayblz AI Listing Writer and public horse facts

Pre-merge `main` on 2026-12-21 was `5c0d38b`. Listing Writer can use a community horse the member can see, and a typed horse name when the id is missing or not visible. Public facts are labeled from stored Stayblz tables and, when web search is on, from public pages including Equibase. `POST /api/horses/lookup-public` is a free signed-in lookup. Creating a horse can fill blank fields and does not overwrite typed values. `POST /api/horses/:id/public-facts` is an owner preview and does not save. Catalog search accepts the horse page `breed`. No migration.

To roll this back, deploy `5c0d38b` and reload. No tables change.

# Landing meetings, Race 1 cache, and entries-ahead race open

Pre-merge `main` on 2026-12-21 was `c731f2b`. A FormFav 404, 400, or 422 is an empty lookup and does not set `partial` on a multi-day meetings range. A greyhound outage does not set it. Another outage sets it only when that day and code still have no meetings, except a later day that already has meetings. `Parx` displays as `Parx Racing` and keeps the slug `parx`. Stored entries cards use parser version 2, so a card saved before that (Race 1 missing) is fetched again. The Horse Racing Nation post time is not stored as the race name. `GET /api/stayblz-data/formfav/race` accepts a North American track timezone and still asks FormFav with New York or Los Angeles. No migration.

To roll this back, deploy `c731f2b` and reload. No tables change. The next entries refresh rewrites stored cards.

# Entries & Results audit fixes

Pre-merge `main` on 2026-12-21 was `869efe9`. Meetings aliases such as Parx and Parx Racing collapse to one card. A FormFav 404, or a greyhound 400, does not mark the meetings list partial. Horse Racing Nation Race 1 runners without a horse profile link stay on the card. Today's results refresh after 60 seconds. No migration.

To roll this back, deploy `869efe9` and reload. No tables change.

# Stayblz Data Results archive


Pre-merge `main` on 2026-12-21 was `2524fee`. `GET /api/stayblz-data/results` returns stored charts for today through the past 14 days, including every track, a compact winner strip, and full finishing order, times, and payouts. Search is `GET /api/stayblz-data/results/search?q=`. Past results are not blocked when `FEATURE_ENTRIES_AHEAD` is off. The routes stay hidden unless `FEATURE_RESULTS_ARCHIVE` is exactly `on`. Migration `migrations/202612280012_results_archive.sql` is not applied. The down file is `migrations/202612280012_results_archive.down.sql`. Actions → "Enable results archive" applies that migration, sets the flag, and reloads. This change does not start that workflow.

To roll this back, set `FEATURE_RESULTS_ARCHIVE` off and reload, or deploy `2524fee`. Drop `results_archive_races` and `results_archive_days` only after that deploy, and only with approval.

# Los Alamitos, Meadowlands, and Mohawk entries

Pre-merge `main` on 2026-12-21 was `22a242f`. With `FEATURE_ENTRIES_AHEAD` exactly `on`, the entries refresh also reads the Los Alamitos free-program PDF, Meadowlands entries and program PDFs, and Woodbine Mohawk free-program PDFs. Los Alamitos stays race code `gallops`. Meadowlands and Mohawk are stored as `harness`, with `America/New_York` and `America/Toronto`. A missing or unreadable file skips that track only. Equibase is not requested. The manual workflow `.github/workflows/entries-ahead-enable.yml` applies `migrations/202612280011_entries_ahead.sql` and sets `FEATURE_ENTRIES_AHEAD`. The down file is `migrations/202612280011_entries_ahead.down.sql`.

To turn the feature off, run that workflow with `off`. To roll the code back, deploy `22a242f` and reload. Drop the entries-ahead tables only after that deploy, and only with approval. The earlier Horse Racing Nation cards stay.

# Stayblz AI race briefing US distances

Pre-merge `main` on 2026-12-21 was `48be9ba`. `POST /api/ai/race-briefing` writes North American distances in furlongs, miles, or Quarter Horse yards. Race Overview keeps formatted money and the track-local post time, and it does not append a raw meter, purse, or UTC summary. No migration.

To roll this back, deploy `48be9ba` and reload. No tables change.

# Entries ahead of FormFav

Pre-merge `main` on 2026-12-21 was `776d07f`. Entries & Results adds Horse Racing Nation thoroughbred meetings that FormFav did not already return, from today in Utah forward, only when `FEATURE_ENTRIES_AHEAD` is exactly `on`. The schedule starts 15 seconds after boot and then every 30 minutes. It looks at least 10 days ahead, continues through empty days, and stops after 7 empty North American days or 28 days ahead. Today and tomorrow are reread on each 30-minute pass. Later cards are reread every 6 hours unless a new track appears. A meeting without a named runner is not shown. Cards keep the published conditions, wager menu, and track timezone. The same pass may add optional runner details, including sex, dam, dam sire, and black-type flags Claim Game reads. A Fillies or Fillies & Mares restriction fills a missing female sex. Past days, FormFav meetings, and results are left as they were. Equibase is not requested. Harness and greyhounds are not published on that host. Migration `migrations/202612280011_entries_ahead.sql` is not applied. The down file is `migrations/202612280011_entries_ahead.down.sql`.

To roll this back, set `FEATURE_ENTRIES_AHEAD` to anything other than `on` and reload, or deploy `776d07f`. Drop `entries_ahead_cards` and `entries_ahead_scans` only after that deploy, and only with approval. FormFav rows stay.

# Claim Game scout-rule hard filters, entries-ahead board, and pick copy

Pre-merge `main` on 2026-12-21 was `f68a225`. When a scout rule is active, `GET /api/claim-game/picks` returns only exact matches in `picks`, plus `exactMatchCount` and a separate `nearMisses` list. The Claim Game board also reads upcoming claiming entries from `entries_ahead_cards` when that table exists, and still answers from FormFav if the table is missing. Valid claiming horses without a stored value signal stay in the weekly pool, ranked below horses with a signal. A light card may return more than two horses from one race. A `$0` or missing sale is left out of the why-claim copy, those sentences start with a capital letter, and the board and picks responses include `updatedAt`. No migration. This change does not apply `migrations/202612280011_entries_ahead.sql`.

To roll this back, deploy `f68a225` and reload. No tables change.

# Stayblz AI race briefing load time

Pre-merge `main` on 2026-12-21 was `8c5f5c2`. `POST /api/ai/race-briefing` reads the stored card and claim signals together, skips public web search when every live runner already has form, and reuses that member's briefing for the same race and mode for 60 seconds. `factsOnly: true` returns the stored-fact briefing without calling the model. A reused briefing does not call the model again. No migration.

To roll this back, deploy `8c5f5c2` and reload. No tables change.

# Stayblz AI race briefing fallback and readable facts

Pre-merge `main` on 2026-12-21 was `8c5f5c2`. If the model fails or stops at 25 seconds, `POST /api/ai/race-briefing` still returns a briefing from the stored race facts, marked as that fallback. The fallback says Stayblz AI could not finish writing the briefing. Overview, connection, and runner lines are full sentences. Money amounts use commas, black-type lines do not say "on file", and a projected-order reason does not repeat the runner brief. Missing facts stay omitted. Runner records are plain text. Unrun starts and repeated class names are left out. No migration.

To roll this back, deploy `8c5f5c2` and reload. No tables change.

# Stayblz AI race briefing content

Pre-merge `main` on 2026-12-21 was `8c5f5c2`. `POST /api/ai/race-briefing` still returns the stored-fact handicapping briefing. When a FormFav entry is missing form, pedigree, or race notes, the briefing reads the saved race form Stayblz already kept. Each runner brief and projected-order reason cites the stored considerations that apply, and a missing fact stays Not on file. Post times are shown in the track timezone. The batched reads and 25 second model cap stay in place. No migration.

To roll this back, deploy `8c5f5c2` and reload. No tables change.

# Stayblz AI race briefing timeout

Pre-merge `main` on 2026-12-20 was `652e475252be2d0fae3bb0e6d9d369fdac6ad641`. `POST /api/ai/race-briefing` still returns the stored-fact handicapping briefing. Stored runner history, sales, workouts, and trainer or jockey finishes are read in batches. Finished briefings are scored by the background job, and the model call stops at 25 seconds. Unknown bloodstock fields stay `Not on file`. Public web search still excludes Equibase. No migration.

To roll this back, deploy `652e475252be2d0fae3bb0e6d9d369fdac6ad641` and reload. No tables change.

# Claim Game track trainer monthly snapshots

Pre-merge `main` on 2026-12-21 was `8215815`. `GET /api/claim-game/track-trainers?track=` serves one stored trainer list per track for the current America/Denver calendar month. The first request after the month rolls over rebuilds that list from stored race-card entries, after merging spelling variants of the same trainer. A failed or empty rebuild keeps the last good list. The response adds `updatedAt`, the time that stored list was written. Trainer phone, email, and website stay empty. The route stays behind sign-in, Claim Game access, and `FEATURE_CLAIM_GAME_TRACK_TRAINERS`. Migration `migrations/202612280010_claim_game_track_trainer_snapshots.sql` is not applied. Until it is applied, the route still builds the list from race cards on each request. The down file is `migrations/202612280010_claim_game_track_trainer_snapshots.down.sql`.

To roll this back, deploy `8215815` and reload. Drop `claim_game_track_trainer_snapshots` only after that deploy, and only with approval. Race cards and Claim Game rows stay.

# Claim Game track trainers flag workflows

Pre-merge `main` on 2026-12-21 was `812f7160bd1bb59ccc732b5ac4c7272707e12fa7`. Actions → "Turn on Claim Game track trainers" sets `FEATURE_CLAIM_GAME_TRACK_TRAINERS=on` in the API server `.env`, reloads pm2, and fails unless `GET /api/features` then reports `claimGameTrackTrainers: true`. Actions → "Turn off Claim Game track trainers" sets that same line to `off` and fails unless the flag then reports false. Both run only when started by hand. Each run copies `.env` first and changes no other flag. This change does not start either workflow.

To roll this back, deploy `812f7160bd1bb59ccc732b5ac4c7272707e12fa7`. The workflow files leave with that deploy. If the flag was already turned on, run the off workflow before that deploy, or set `FEATURE_CLAIM_GAME_TRACK_TRAINERS` off and reload. No tables change.

# Claim Game track trainers

Pre-merge `main` on 2026-12-21 was `2f99bf8e3841a062f7fb13a71bba959e5c553843`. `GET /api/claim-game/track-trainers?track=` lists every trainer stored for that track on the Claim Game board, Claim Game value rows, stored race cards, and stored race history. Queries filter by the matching track and page through those rows. It returns a nominations-hub official website when that seed stores an `https` URL, and otherwise a verified official track site. Belmont Park uses `https://www.nyra.com/belmont/`. Mahoning Valley uses `https://www.pennentertainment.com/hollywood-mahoning/`, the page `hollywoodmahoningvalley.com` redirects to. Trainer phone, email, and website stay empty because those contacts are not on file. The route stays behind sign-in and Claim Game access. `FEATURE_CLAIM_GAME_TRACK_TRAINERS` is off unless the value is exactly `on`. `/api/features` then sends `claimGameTrackTrainers: true`. No migration.

To roll this back, set `FEATURE_CLAIM_GAME_TRACK_TRAINERS` off and reload, or deploy `2f99bf8e3841a062f7fb13a71bba959e5c553843`. No tables change.

# Los Alamitos workout sync lookback and missing files

Pre-merge `main` on 2026-12-20 was `652e475252be2d0fae3bb0e6d9d369fdac6ad641`. After the 90-day Los Alamitos backfill, the daily pass looks back 45 days (`WORKOUTS_LOSALAMITOS_LOOKBACK_DAYS`, default 45). A source video that answers 404 is skipped and does not keep the backfill open. Newly stored horse names drop trailing gate, time, breed, and listing notes. Ingest confirms one exact Stayblz horse match, including index aliases, and leaves close or ambiguous names suggested. A newly stored daily-run clip with a confirmed match notifies owners and followers in the app and by Web Push. Backfill clips do not notify. Existing confirmed clip links and other stored clip rows are not rewritten. No migration.

To roll this back, deploy `652e475252be2d0fae3bb0e6d9d369fdac6ad641` and reload. No tables change.

# Public horse race history, replay clips, and header stats

Pre-merge `main` on 2026-12-20 was `80d149a4588d8497ddb6b2714d8323342b692713`. `GET /api/public/racing-horses/history?code=&name=` returns stored race rows, career stats, and a verified photo or null. A race video is a single-race replay, or a chapter-clipped segment of a race-day broadcast. An unclipped full-day stream is never returned. `GET /api/public/horses/:id/share` fills a race-data header from those stored starts when the card had no window, and returns null instead of 0 when nothing is on file. `POST /api/admin/workouts/youtube-backfill` walks older uploads-playlist pages and stores clip metadata, including chapter timestamps in `owner_name`. No migration. This change does not run the backfill.

To roll this back, deploy `80d149a4588d8497ddb6b2714d8323342b692713` and reload. Stored clips stay.

# Stayblz AI hip analysis from the catalog page

Pre-merge `main` on 2026-12-20 was `6ec2f67ebb763f9ebd49b85e50f23670e054e4ef`. Analyze Hip with AI still answers on `/api/ai/sale-hip` and the other sale-hip paths. `POST /api/ai/hip-analysis` returns the same grounded breakdown: catalog page text, the sire's stud fee from `stallions` or `Stud fee not on file in Stayblz`, 1st and 2nd dam details from the page, and an AI valuation estimate that uses only real Stayblz sale comps. No migration.

To roll this back, deploy `6ec2f67ebb763f9ebd49b85e50f23670e054e4ef` and reload. No tables change.

# Warm Claim Game board, weekly picks, and dashboard growth

Pre-merge `main` on 2026-12-20 was `e79681f20a261af6070e5362c173e4a16c97cc00`. A warm Claim Game board or weekly picks read reuses the shared board and the last scout briefs, watchlist, review rows, and scout rules. Those member rows are dropped when that person watches, unwatches, changes a status, or saves scout rules. Dashboard growth keeps the last saved answer, a visit updates the since-last-visit lines on that saved answer, and a visit no longer clears alerts, messages, or unread counts. Checklist dismiss updates the saved growth answer. A Getting Started event still drops only the growth answer so the next read shows the new step. No migration.

To roll this back, deploy `e79681f20a261af6070e5362c173e4a16c97cc00` and reload. No tables change.

# Stayblz AI race briefing

Pre-merge `main` on 2026-12-20 was `872c01cda4877938e3604f60acc1179ff787c477`. `POST /api/ai/race-briefing` still uses the same sign-in, consent, complimentary admin, and usage meter. It returns the earlier `headline`, `briefing`, `keyContenders`, and `paceScenario` fields, and it adds `summary`, `sections`, `markdown`, `raceOverview`, `projectedOrder`, `runners`, `betStructures`, and the disclosure line. Runner history, sales, trainer or jockey percentages, and `bloodstock` come only from stored Stayblz rows, plus a cited public web note when search returns one. Unknown bloodstock fields are `Not on file`. A public web search, when the xAI connection can run one, excludes Equibase and falls back to the stored rows if the search fails. Each projection is saved in `stayblz_ai_race_briefing_outcomes` when that table exists, then scored after official results. Migration `migrations/202612280008_ai_race_briefing_outcomes.sql` is not applied. A missing table does not fail the briefing.

To roll this back, deploy `872c01cda4877938e3604f60acc1179ff787c477` and reload. Leave the new table in place, or drop it later with `migrations/202612280008_ai_race_briefing_outcomes.down.sql` after this code is no longer deployed.

# Claim Game scout rules for weekly Top 20 picks

Pre-merge `main` on 2026-12-20 was `21c86de9935c0ebaa3cfa7e5ebbb05e0e506ca57`. Personalized scout rules let a member choose sex, black-type, starts, age, and claiming-price bounds for `GET /api/claim-game/picks`. Exact matches rank first; closest matches backfill to 20 with `matchType` and `missedRules`. Preferences are `GET`/`PUT /api/claim-game/preferences`. Migration `migrations/202612280009_claim_game_scout_rules.sql` is not applied by deploy. Reads and writes fall back to defaults when the table is missing.

To roll this back, deploy `21c86de9935c0ebaa3cfa7e5ebbb05e0e506ca57` and reload. If the table was applied, after this code is no longer deployed apply `migrations/202612280009_claim_game_scout_rules.down.sql`. That drops only `claim_game_scout_rules`. It does not delete consents, watchlists, value reports, or accounts.

# Claim Game Top 20 watch, stakes, and claiming copy

Pre-merge `main` on 2026-12-19 was `e09128184d7adce36716bf6e2bf549f8ca551185`. Watchlist items return `entryId`, `postTimeAlert`, and the member's status. Turning Watch off, or `DELETE /api/claim-game/watchlist/:id` with the watch id, value-entry id, or horse key, removes the horse from My Targets. `PATCH` of `alertBeforePost` keeps the horse and returns the updated alert boolean. `PATCH /api/claim-game/scout-briefs/:id` accepts the pick id, scout brief id, watchlist id, or horse key, and stores `watching`, `targeting`/`shortlisted`, `claimed`, and `passed`/`dismissed`. Weekly picks label dam black type as the dam's record, drop stakes lines that cannot belong to that runner, show the claiming dollar amount, and write a horse-specific why line from stored earnings, class, dam black type, and sale price. No migration.

To roll this back, deploy `e09128184d7adce36716bf6e2bf549f8ca551185` and reload. No tables change.

# Stayblz AI match, usage, and mare picker

Pre-merge `main` on 2026-12-19 was `8fd93e77953f14898be58fe75e499ac2b612bd9c`. Stallion Match reads a mare's stored sire and broodmare sire when those facts are on file, and otherwise accepts `sire` / `mareSire` and `damSire` / `broodmareSire` from the request. The same mare and budget return the same published stallions even when the model sends an empty match list. Missing-field labels are plain English. A Stayblz AI run returns `usage.used`, `usage.included`, `usage.remaining`, `usage.overage`, and `usage.byFeature`. The mare picker leaves out blank and Pending names and lists each horse once. No migration.

To roll this back, deploy `8fd93e77953f14898be58fe75e499ac2b612bd9c` and reload. No tables change.

# Claim Game weekly value picks

Pre-merge `main` on 2026-12-19 was `c88d09a23e00431044f8e1485460b04d217f8833`. `GET /api/claim-game/picks` returns up to 20 upcoming claiming horses from the board already built for that member. Each pick keeps the stored scout text, including the full dam stakes line. No migration.

To roll this back, deploy `c88d09a23e00431044f8e1485460b04d217f8833` and reload. No tables change.

# Stayblz AI uses stored barn, race, and sale facts

Pre-merge `main` on 2026-12-19 was `d29d100c8303d0143e61ecbd97972a38c6be79ff`. Stayblz AI status returns both `hasConsent` and `consented`. Stallion Match returns structured matches. Note-to-Invoice returns integer cents as both `unitCents` and `unitPriceCents`, and it matches a barn horse and client when those names are on file. Race Briefing, Sale Hip Scout, and Barn Copilot read stored Stayblz rows before the model runs. An invoice draft is not created and is not sent. No migration.

To roll this back, deploy `d29d100c8303d0143e61ecbd97972a38c6be79ff` and reload. No tables change.

# One catalog page as a PDF

Pre-merge `main` on 2026-12-19 was `df095b293af412c0979c256a12fd909a0cea8437`. `GET /api/auction/hips/:id/catalog-page.pdf` returns that hip's catalog page as a one-page PDF. The source file is read only from a known auction-house host or the private catalog bucket. No migration.

To roll this back, deploy `df095b293af412c0979c256a12fd909a0cea8437` and reload. No tables change.

# Hip warm-up no longer fills the database gate

Pre-merge `main` on 2026-12-19 was `16e784dfd846bb5ee7129f9e5a3432cf280cf8f4`. Hip warm-up now covers only upcoming or live sales that already have hips, one sale at a time, and skips a run that is still going. Warmed hip pages stay fresh for 5 minutes. The catalog warm-up runs every 4 minutes. The Claim Game board rebuild runs every 5 minutes. `GET /api/auction/sales/:id` keeps the last good sale for 30 seconds. No migration.

To roll this back, deploy `16e784dfd846bb5ee7129f9e5a3432cf280cf8f4` and reload. No tables change.

# Cold loads stay on the last good answer

Pre-merge `main` on 2026-12-19 was `7729d83d4926e7c8f82a40efbfc45372ef45d082`. The Claim Game board, dashboard growth, nomination lists, auction hip pages, and hip detail return the last good answer while a refresh runs. The shared Claim Game board and upcoming or live sale hip pages are rebuilt in the background. A finished sale with recorded results is not synced or warmed again. Hip detail reads the sale and media together. No migration.

To roll this back, deploy `7729d83d4926e7c8f82a40efbfc45372ef45d082` and reload. No tables change.

# Search and stats from stored results

Pre-merge `main` on 2026-12-19 was `a00e330b100848a875cd4a0717fcfaf152bd5304`. Search, jockey and trainer stats, runner stats, and track bias are counted from stored final results first. A stored FormFav stats body is next. FormFav is called only when both are missing. No new table. Nothing is invented.

To roll this back, deploy `a00e330b100848a875cd4a0717fcfaf152bd5304` and reload. Stored rows stay.

# Stayblz AI workflow paths

Pre-merge `main` on 2026-12-19 was `07015d1871cee5714f43d1da1810b2a76caf4450`. Stayblz AI accepts the workflow paths and field names the app posts, including Sale Hip Analyzer. A stored catalog hip and its sale result are used when a hip id or sale and hip are given. Keeneland January hips are saved from the published barn, consignor, and covering indexes before hip pages are read. Broodmare sire is filled from the hip page. No migration.

To roll this back, deploy `07015d1871cee5714f43d1da1810b2a76caf4450` and reload. No tables change. Stored hips stay.

# Faster signed-in reads and warm public catalogs

Pre-merge `main` on 2026-12-19 was `4ea8a8c6eafea3ef87b340bb1bdb73f7d6366854`. Signed-in alerts, dashboard growth, the message list, and unread counts are remembered for 20 seconds per person and dropped when that person sends, reads, or changes alert settings. The dashboard asks only for runners changed since the last visit. Public stallions, auction sales, racing days, and the nominations catalog are filled when the API starts and refreshed in the background. Calendar items on `GET /api/nominations/races` no longer repeat `eligibilitySummary`, which the race card already carries. The documented item fields stay.

Migration `migrations/202612280007_speed_read_indexes.sql` adds two read indexes. It is not applied by deploy. The reads still work before it is applied.

To roll this back, deploy `4ea8a8c6eafea3ef87b340bb1bdb73f7d6366854` and reload. If the indexes were applied, they can stay. To drop only those indexes, after this code is no longer deployed, apply `migrations/202612280007_speed_read_indexes.down.sql`.

# QA cleanup for breed, dashboard, workouts, nominations, and racing copy

Pre-merge `main` on 2026-12-19 was `c56152b90275e5be66b2eddede7ffbc8662ea8b1`. Quarter Horses keep their breed on My racing. Dashboard activity is deduplicated and the counts match the rows shown. Horse workouts return an empty pending list if the read does not finish, and internal scrape notes stay off the response. Nomination shop labels drop a repeated year and a repeated track name. Stayblz Data errors say Stayblz Racing Data. Auction sync keeps stored pedigree and sale results, and the Keeneland January and Heritage Winter catalogs are read from the published books. A repeat Claim Game board page reuses the board built in the last minute. No migration.

To roll this back, deploy `c56152b90275e5be66b2eddede7ffbc8662ea8b1` and reload. No tables change.

# Claim Game scout notes, board pages, and status

Pre-merge `main` on 2026-12-19 was `630041eeebc794b6987dd9166e8ee7718f2cd79f`. The Claim Game board again returns the scout notes the page shows. `GET /api/claim-game/board` can return one page, and concurrent cold reads share one horse fetch. `/api/status` is not ok when the database is slow, recent errors are at least 5%, or recent answers are slower than 5 seconds. Race data leaves `checking` after a startup check of up to 8 seconds. The Gold Coast Yearling Sale hip list is filled from the published catalogue PDF. No migration.

To roll this back, deploy `630041eeebc794b6987dd9166e8ee7718f2cd79f` and reload. No tables change. Imported hips stay.

# Claim Game board stays small

Pre-merge `main` on 2026-12-19 was `c42f989c77fdd10bfb84d72c7b129c824d24f054`. `GET /api/claim-game/board` reads the saved horse columns the page uses and does not read the stored import blob. The shared horse rows are kept in memory for 60 seconds and cleared when a report is imported. A member's review rows are still read on each request. No migration.

To roll this back, deploy `c42f989c77fdd10bfb84d72c7b129c824d24f054` and reload. No tables change. Imported horses stay.

# Claim Game board loads every imported horse

Pre-merge `main` on 2026-12-19 was `3d79e66ed382ea3694c43d4567ccc5711f805338`. After a 1,749-horse import, `GET /api/claim-game/board` and `GET /api/claim-game/reports` read the saved horses in pages of 1,000. A member's review rows are read by account, not by a long list of horse ids. Other Claim Game reads that look up many ids do that in groups of 100. No migration.

To roll this back, deploy `3d79e66ed382ea3694c43d4567ccc5711f805338` and reload. No tables change. Imported horses stay.

# Claim Game value report uses smaller batches

Pre-merge `main` on 2026-12-19 was `1a2921bb0780b4d71f15001e5573a8213aeb3fcb`. This release saves an imported Claim Game value report in batches of 25 horses. Each batch may take up to 60 seconds, and a timeout or network error is tried again up to 3 times. The report row is written first, then the horses, then any horse that file no longer includes is removed from that report. The saved counts, `raw` horse rows, and displayed value fields stay the same. A save failure still answers `The value report couldn't be saved. Try again.` The server log prints the batch number and a redacted database code and hint. No migration. The existing value tables are enough.

This pull request does not start Actions → "Import Claim Game value report" and does not write the December 18 report.

To roll this back, deploy `1a2921bb0780b4d71f15001e5573a8213aeb3fcb` and reload. No tables change. Horses already saved stay. A later import of the same file still updates those horses.

# Claim Game value report saves in batches

Pre-merge `main` on 2026-12-19 was `de8e76b98725d809c02e1ccf16f7e769bd062f67`. This release saves an imported Claim Game value report in batches of 100 horses. The report row is written first, then the horses, then any horse that file no longer includes is removed from that report. The saved counts, `raw` horse rows, and displayed value fields stay the same. A save failure still answers `The value report couldn't be saved. Try again.` The server log prints a redacted database code and hint. No migration. The existing value tables are enough.

This pull request does not start Actions → "Import Claim Game value report" and does not write the December 18 report.

To roll this back, deploy `de8e76b98725d809c02e1ccf16f7e769bd062f67` and reload. No tables change. Horses already saved stay. A later import of the same file still updates those horses.

# Nominations shop list includes stored stake facts

Pre-merge `main` on 2026-12-19 was `100a371071c1b45eeb86e9c8ca020747b64157c9`. `GET /api/nominations/races` still returns every field it returned before. Each race card also includes the stored trials text, finals text, eligibility note, race end date, added purse, estimated purse, and official page. Each deadline on that card keeps `dueOn` and `label`, and also includes the amount, the kind, and the due note. No migration. The values were already stored.

To roll this back, deploy `100a371071c1b45eeb86e9c8ca020747b64157c9` and reload. No tables change.

# Set a Stayblz platform role by hand

Pre-merge `main` on 2026-12-19 was `4691e45d0ee71eaf29ff790dc0671e0da4283650`. This release adds Actions → "Set Stayblz platform role". A manual run sets `platform_role` for exactly one active account. The operator passes `target_email` and `target_role` (`member`, `admin`, or `superadmin`). `member` is stored as `customer`. The run calls `public.set_platform_role` through `DATABASE_URL` on the API server and does not print that URL. The API key cannot change a platform role. The workflow does not run on push, does not change `.env` or flags, does not reload the API, and does not import a Claim Game report.

This pull request does not start that workflow and does not change any account.

To roll this back, deploy `4691e45d0ee71eaf29ff790dc0671e0da4283650` and reload. No tables change. A role already changed by a later run stays until someone sets it back with the same function.

# Import a Claim Game value report by hand

Pre-merge `main` on 2026-12-19 was `7afc0ee557037af757c82d50bf1110142da98820`. This release adds Actions → "Import Claim Game value report". A manual run downloads an HTTPS `report_url` and saves it with the same `importValueReport` function as `POST /api/claim-game/value-reports`. The report JSON is not in the repository. The workflow does not run on push, does not apply migrations, does not change `.env` or flags, does not reload the API, and does not gather horses.

This pull request does not start that workflow and does not write the December 18 report.

To roll this back before the workflow has been started, deploy `7afc0ee557037af757c82d50bf1110142da98820` and reload. No tables change. If a report has already been imported, those rows stay. Sending the same file again updates the same horses. The down file for the value tables is `migrations/202612280004_claim_game_value.down.sql`, and it is not part of this rollback.

# Google and passkey database and flag workflows

Pre-merge `main` on 2026-12-19 was `693d458dfbffb2d3ba65ac72e292f016f05699d2`. Actions → "Apply Google and passkeys database" applies only `migrations/202612280006_google_and_passkeys.sql` and checks that `account_google_links`, `account_passkeys`, and `webauthn_challenges` exist. Actions → "Turn on Google and Face ID sign-in" sets `FEATURE_PASSKEYS=on` and reloads the API. It sets `FEATURE_GOOGLE_SIGNIN=on` only when that box is checked and `GOOGLE_OAUTH_CLIENT_ID` is given or already in the server `.env`. Neither workflow runs on push. This change does not start either workflow, does not apply the migration, and does not turn the flags on.

To roll this back, deploy `693d458dfbffb2d3ba65ac72e292f016f05699d2` and reload. The workflow files leave with that deploy. If the migration was already applied, the three tables stay until someone applies `migrations/202612280006_google_and_passkeys.down.sql` after the Google and passkey code is no longer deployed. That down file does not delete accounts.

# Google sign-in and passkeys

Pre-merge `main` on 2026-12-18 was `934b61642828102f0c9996b03e318b32cfc596bc`. This release adds Google sign-in and WebAuthn passkeys (Face ID, fingerprint, or the device screen lock). Stayblz stores a Google subject and a passkey public key. It does not store a face image or a face template. Email and password sign-in is unchanged.

`FEATURE_GOOGLE_SIGNIN` and `FEATURE_PASSKEYS` are off unless each value is exactly `on`. `GET /api/features` reports `googleSignIn` (true only when the flag is on and `GOOGLE_OAUTH_CLIENT_ID` is set) and `passkeys`. While a flag is off, its routes answer 404. A signed-out passkey list still answers 401.

Migration `migrations/202612280006_google_and_passkeys.sql` is not applied by deploy. It is numbered after `202612280005_claim_game_value_profile.sql`. If it is missing and a flag is on, those sign-in routes answer 503 `google_unavailable` or `passkeys_unavailable`. They do not answer 500. The contract for the website is `docs/google-and-passkeys.md`.

To roll this back, deploy `934b61642828102f0c9996b03e318b32cfc596bc` and reload. Leave both flags unset, or set them to anything other than `on`. Saved rows stay until someone applies `migrations/202612280006_google_and_passkeys.down.sql` after this code is no longer deployed. That drops the Google link, passkey, and challenge tables. It does not delete accounts, Claim Game tables, Claim Game value reports, race briefings, or saved FormFav rows.

# Serve stored racing data before calling FormFav

Pre-merge `main` on 2026-12-18 was `c050893123b67bf0cd5f3ac7a9159171ed961abd`. A published Stayblz card is served first. A stored FormFav body of any age is next and is not requested again. FormFav is called only when neither has the data. A 429 pauses further FormFav calls for `Retry-After`. Horse Racing Nation is not collected into the database: its terms forbid copying and reuse without written permission. Nothing is invented.

No new table. Production still needs `migrations/202612120001_formfav_archive.sql` and then `migrations/202612270002_formfav_archive.sql` before the stored copy can answer. They are not applied by deploy. Actions → "Apply FormFav archive database" can apply those two files only. This change does not start that workflow. `FORMFAV_SAVED=off` stops the database read. It is not set here.

To roll this back, deploy `c050893123b67bf0cd5f3ac7a9159171ed961abd` and reload. Saved FormFav rows stay. The earlier saved-data fallback stays with that deploy.

# Saved racing data when FormFav is down

Pre-merge `main` on 2026-12-18, after the race briefing without a horse name (#159), was `43b3a0ba0dd90233bce586a27b3010a027b1590e`. This branch was opened from `b414e268aaf63bdbaf71ed652a49412779ba1469`, then took Claim Game value at `ef2f2a21e167f0883314166c424fee4e14b0b24e`, and then took that later main. When a live FormFav request fails, meetings, race cards, search, and the A–Z index can answer from FormFav responses already stored (`formfav_archive`, `formfav_snapshots`, and the catalog tables) and from a published racing card when one track matches. The answer says `saved` or `stale` and includes `savedAt` when that time was stored. Nothing is invented. A request FormFav answers 404 stays 404. If nothing is stored, the answer is still 503 `FormFav data isn't available right now.`

No new migration. `migrations/202612120001_formfav_archive.sql` and `migrations/202612270002_formfav_archive.sql` are not applied by this change. `FORMFAV_SAVED=off` stops the database read. It is not set here.

`GET /api/status` still returns `raceData` as `on`, `off`, `checking`, or `failing`. `raceDataDetail.reason` is `missing_key`, `refused`, `timeout`, `quota`, or `upstream`. The key is not included.

To roll this back, deploy `43b3a0ba0dd90233bce586a27b3010a027b1590e` and reload. No tables change. Saved FormFav rows stay. The race briefing and Claim Game value stay with that deploy.

# Race briefing without a horse name

Pre-merge `main` on 2026-12-18 was `ef2f2a21e167f0883314166c424fee4e14b0b24e`. `POST /api/ai/race-briefing` accepts a track, date, race number, and `pre_race` or `post_race` when no horse is named. A horse name that is present and longer than 80 characters is rejected. No migration and no flag. To take it down, deploy `ef2f2a21e167f0883314166c424fee4e14b0b24e` and reload.

# Claim Game value on the horse profile

Pre-merge `main` on 2026-12-18 was `b414e268aaf63bdbaf71ed652a49412779ba1469`. A horse profile reads the Claim Game value already saved for that horse. `POST /api/ai/claim-value` drafts an explanation of that saved value and its risks. It does not recompute a ratio, invent a vet result, or send a notification. `POST /api/claim-game/value-gather` is the admin step that fills those rows from Horse Racing Nation and PedigreeQuery, or from a saved horse record. It does not request Equibase, does not invent a vet result, and does not send a notification.

Migration `migrations/202612280005_claim_game_value_profile.sql` is not applied by deploy. The profile still answers when it is missing. The claiming-value draft answers 503 `claim_value_unavailable` until the value tables and this migration are applied.

To roll this back, deploy `b414e268aaf63bdbaf71ed652a49412779ba1469` and reload. Saved claim rows stay. To drop the name key and the claiming-value usage feature, after this code is no longer deployed, apply `migrations/202612280005_claim_game_value_profile.down.sql`. That deletes only `claiming_value` usage rows. It does not delete claim entries, horses, or other Stayblz AI runs. The gather itself adds no table.

# Claim Game database setup without the Postgres command-line client

Pre-merge `main` on 2026-12-18 was `b4f36fe371e1e26c281d9bd80f4bdb83182900ab`. Actions run 50377778289 stopped before any database command because the server has no `psql`. This release keeps the hand-run workflow, Actions → "Apply Claim Game database". It still applies `migrations/202612280002_claim_game.sql` and then `migrations/202612280004_claim_game_value.sql`, then prints the eight Claim Game table names and row counts. It reads `DATABASE_URL` from the server `.env` and does not print it. It does not run on push, does not change `.env` or flags, does not reload the API, and does not import the value report.

Node runs the SQL through the `pg` package. The workflow copies that package and the two SQL files into a temporary directory on the server. The deployed checkout is not moved.

This pull request does not run that workflow. The tables stay unapplied until someone starts it.

To roll this back before the workflow has been started, deploy `b4f36fe371e1e26c281d9bd80f4bdb83182900ab` and reload. No tables change. The earlier run did not apply SQL. If the workflow has already been started, the tables stay until someone applies `migrations/202612280004_claim_game_value.down.sql` and then `migrations/202612280002_claim_game.down.sql`, after this code is no longer deployed. Those down files drop the Claim Game tables. They do not delete races, FormFav rows, accounts, or payment methods.

# Claim Game database setup

Pre-merge `main` on 2026-12-18 was `2c95815044fd3c6ab57a59692074bda29171431a`. This release adds a hand-run workflow, Actions → "Apply Claim Game database". It checks the API server out at current main and applies `migrations/202612280002_claim_game.sql` and then `migrations/202612280004_claim_game_value.sql`. It does not run on push, does not change `.env` or flags, does not reload the API, and does not import the value report.

This pull request does not run that workflow. The tables stay unapplied until someone starts it.

To roll this back before the workflow has been started, deploy `2c95815044fd3c6ab57a59692074bda29171431a` and reload. No tables change. If the workflow has already been started, the tables stay until someone applies `migrations/202612280004_claim_game_value.down.sql` and then `migrations/202612280002_claim_game.down.sql`, after this code is no longer deployed. Those down files drop the Claim Game tables. They do not delete races, FormFav rows, accounts, or payment methods.

# Claim Game value report

Pre-merge `main` on 2026-12-18 was `85dd827ec38105326b2c9835e7ac690b266b9444`. This release stores an imported value report and adds those horses to `GET /api/claim-game/board`. The five price bands and the existing entry fields stay. `value` is null until a report is imported. Access is unchanged: $99/month, consent, 402 `PAYMENT_METHOD_REQUIRED`, and complimentary access for admins. Historical races stay off the board and cannot be saved as a watch or a claim.

Migration `migrations/202612280004_claim_game_value.sql` is not applied by deploy. The board still answers without it. Import then answers 503 `claim_game_unavailable`.

To roll this back, deploy `85dd827ec38105326b2c9835e7ac690b266b9444` and reload. Saved rows stay until someone applies `migrations/202612280004_claim_game_value.down.sql` after this code is no longer deployed. That drops the value-report tables. It does not delete scout briefs, watchlists, consents, races, FormFav rows, accounts, or payment methods.

# Race card runner fields

Pre-merge `main` on 2026-12-18 was `d851189aedd98118e20d6a6f586857c94e6cada3`. `GET /api/stayblz-data/formfav/race` copies morning line, owner, breeder, broodmare sire, and surface only when FormFav sent them or one published racing card matches the date, race, track, and horse. State bred stays empty. Nothing is estimated.

To roll this back, deploy `d851189aedd98118e20d6a6f586857c94e6cada3` and reload. No new tables.

# Database request cap and status

Pre-merge `main` on 2026-12-18 was `9c630c6cd689bae2555a678d10aeb2344cdbf1ea`. This release caps in-flight PostgREST calls at 16 unless `DB_REQUEST_GATE` is exactly `off`. A call that finds the cap full waits 2 seconds, then fails. A sign-in check is cut off at 6 seconds, and a timeout is not checked again for that token for 5 seconds. `GET /api/status` returns HTTP 503 and `ok: false` when the database is `down`, and HTTP 200 with `ok: true` otherwise. The rest of the status JSON is unchanged.

To roll this back, deploy `9c630c6cd689bae2555a678d10aeb2344cdbf1ea` and reload. No new tables. Leave `DB_REQUEST_GATE` unset, or set it to `off` only on the rolled-back API.

# QA audit fixes

Pre-merge `main` on 2026-12-18 was `17e6f3cdeae37e47267481416460b9c43e8ab5e2`. This release stops three production errors from the v0.39 audit and shortens two slow reads.

`GET /api/shortlist-workbooks` answers 503 `shortlist_workbooks_unavailable` when `sale_shortlist_workbooks` is not on the database yet. It does not answer 500. `POST /api/dashboard/growth/events` accepts the website's `{ event, stepKey, channel, surface, completedCount }` body. A missing onboarding table still answers 200 with `saved: false`. `GET /api/updates` includes each post's reaction counts from one batched read. `GET /api/updates/reactions` stays. `GET /api/public/stallions` sends `Cache-Control: public, max-age=60, stale-while-revalidate=300`. The nomination race list groups events once and loads horse fits alongside document counts.

To roll this back, deploy `17e6f3cdeae37e47267481416460b9c43e8ab5e2` and reload. No new tables.

# Stayblz AI

Pre-merge `main` on 2026-12-18 was `daab273f743f5dd6e8309a65a60b70e2c399e350`. This branch was opened from `32c5b6aeb70113a3ce863053925497703b2eb544` and then took the complimentary Claim Game grant already on main. This release adds Stayblz AI: $19/month (`1900` cents) with 100 included Stayblz AI runs and $0.25 (`25` cents) for each extra run. Those amounts are Stayblz prices. Consent is stored in `stayblz_ai_consents`. A person who is not an admin, and who has no active card or US bank account, gets HTTP 402 `PAYMENT_METHOD_REQUIRED` with `returnTo` `/billing/methods?returnTo=/ai`. Admins, superadmins, and addresses in `STAYBLZ_AI_COMPLIMENTARY_EMAILS` are not asked for a card and are not charged an overage.

The six routes draft from horses, care logs, barn billing totals, and published stallions already stored in Stayblz. They do not invent a stat, an earning, a pedigree, a race result, or a vet or sales fact. They say "Registry papers on file" and do not say "Verified owner". An invoice draft is not created and is not sent. Nothing here messages a barn's clients.

Migration `migrations/202612280003_stayblz_ai.sql` is not applied by deploy. If it is missing, status still shows the Stayblz price and writes answer 503 `stayblz_ai_unavailable`. If no `STAYBLZ_AI_API_KEY`, `XAI_API_KEY`, or `OPENAI_API_KEY` is set, a run answers 503 `ai_not_configured` and does not invent a reply.

To roll this back, deploy `daab273f743f5dd6e8309a65a60b70e2c399e350` and reload. Saved rows stay until someone applies `migrations/202612280003_stayblz_ai.down.sql` after this code is no longer deployed. That drops the Stayblz AI consent and usage tables. It does not delete horses, stallions, invoices, accounts, payment methods, or Claim Game.

# Claim Game complimentary access

Pre-merge `main` on 2026-12-18 was `32c5b6aeb70113a3ce863053925497703b2eb544`. An account whose acting role or real platform role is `admin` or `superadmin` opens Claim Game free. `GET /api/claim-game/status` returns `hasAccess: true`, `hasConsent: true`, and `complimentary: true`. The board, profile, and watchlist answer without a `claim_game_consents` row, without a card or US bank account, and without HTTP 402. Approving the price does not write a consent row for that account.

`CLAIM_GAME_COMPLIMENTARY_EMAILS` is an optional comma-separated list of account emails that get the same grant. Unset means nobody is on that list. A regular member is unchanged: $99/month (`9900` cents), a stored consent, and 402 `PAYMENT_METHOD_REQUIRED` when no card, US bank account, or active Pro subscription is on file.

To roll this back, deploy `32c5b6aeb70113a3ce863053925497703b2eb544` and reload. No table changes. Delete `CLAIM_GAME_COMPLIMENTARY_EMAILS` if it was set.

# Onboarding funnel and return nudges

Pre-merge `main` on 2026-12-18 was `92580225896afc7f05d542f440af83f7a2268fee`. This release records Getting Started events and sends a Day 1 and Day 3 reminder only to a member who turned alerts on during setup and has not finished or dismissed it.

Migration `migrations/202612270004_onboarding_funnel_and_hooks.sql` is not applied by deploy. It adds `onboarding_events`, `growth_automation_state` (including `onboarding_share_completed_at`), and the `onboarding_return` notification category. The API still answers if those tables are missing.

`ONBOARDING_NUDGES=off` stops the Day 1 and Day 3 job without a deploy. Race-day entries and results for horses a member follows stay on the existing racing and linked-horse jobs.

To roll this back, deploy `92580225896afc7f05d542f440af83f7a2268fee` and reload. To drop the added tables and the nudge kind, with approval, after this code is no longer deployed: apply `migrations/202612270004_onboarding_funnel_and_hooks.down.sql`. That down file does not touch other alerts.

# Claim Game

Pre-merge `main` on 2026-12-18 was `b664e2dc140fa7aea008592b49dccd618f228a43`. This release adds Stayblz Claim Game: a $99/month Stayblz subscription (`9900` cents, billed monthly) for upcoming claiming-race scouting. The price is Stayblz's. Consent is stored in `claim_game_consents`. A person with no active card or US bank account, and no active Pro subscription, gets HTTP 402 `PAYMENT_METHOD_REQUIRED` with `returnTo` `/billing/methods?returnTo=/claim-game`. Historical races are not charged and are not saved as claim targets.

Danny (an admin or a barn owner) can publish scout briefs and an Entries & Results Claimers Report. `GET /api/claim-game/entries-scan` returns the stored upcoming and recent meetings, races, and horses in one response. The member board only lists real upcoming entries that already have a claiming price, plus published briefs. It does not invent horses.

Migration `migrations/202612280002_claim_game.sql` is not applied by deploy. If it is missing, status says Claim Game is unavailable and writes answer 503 `claim_game_unavailable`.

To roll this back, deploy `b664e2dc140fa7aea008592b49dccd618f228a43` and reload. Saved rows stay until someone applies `migrations/202612280002_claim_game.down.sql` after this code is no longer deployed. That drops the Claim Game tables. It does not delete races, FormFav rows, accounts, or payment methods.

# HRN purse and claiming price

Pre-merge `main` on 2026-12-18 was `ce082b9a318f81bb003a83e4ef072c427b278528`. FormFav meetings and race reads still come from FormFav. When `purse` or `claimingPrice` is null, Stayblz reads the Horse Racing Nation entries page for that US or Canada thoroughbred track and fills only the empty fields. A starter allowance dollar is not a claiming price. Harness and greyhounds are not looked up on HRN. A US harness class code that already contains the claiming price (`40000CLM`, `FM7500CL`) is read from FormFav. An earnings code such as `FMnw7500cd` is not.

`HRN_MONEY=off` stops the lookup. Migration `migrations/202612270003_hrn_race_money.sql` is not applied by deploy. Without it the prices are still returned; they are not kept across a restart. A failed or missing HRN page leaves the FormFav answer as it was.

To roll this back, deploy `ce082b9a318f81bb003a83e4ef072c427b278528` and reload. To drop the cache table, with approval, after this code is no longer deployed: apply `migrations/202612270003_hrn_race_money.down.sql`. Prices already copied onto `formfav_cards` stay.

# Barn client Stayblz invites

Migration `migrations/202612280001_billing_client_stayblz_invites.sql` is not applied by deploy. It adds `billing_clients.linked_user_id`, `billing_client_invites`, and `billing_user_contacts_json`. The client list still answers if those are missing: `stayblzMember` and `stayblzInvite` are null. Inviting then answers 503 `invites_unavailable` and sends nothing.

Nothing is sent when a client is created or edited. `POST /api/workspace/billing/clients/:id/invite` is the only send. `link` sends nothing. Email is not configured for barn invites, so that channel returns the link with `delivered: false`. A text is sent only through the existing Telnyx helper when texting is already on.

To roll this back, deploy the previous API. Saved rows stay until someone applies `migrations/202612280001_billing_client_stayblz_invites.down.sql` after this code is no longer deployed. That drops the invite table and the linked-member column. It does not delete clients.

# Permanent FormFav racing archive

Pre-merge `main` on 2026-12-17 was `3e64bbe40794e1d0541d46ebc1aea8a31ab567dd`. Adds deduplicated raw JSONB snapshot storage (`formfav_snapshots`) and 8 structured catalog tables (`formfav_meetings`, `formfav_cards`, `formfav_entries`, `formfav_horse_profiles`, `formfav_person_profiles`, `formfav_predictions`, `formfav_track_bias`, `formfav_workouts`), and disables the 365-day FormFav history prune so historical data is retained permanently.

Migration `migrations/202612270002_formfav_archive.sql` is not applied by deploy and degrades gracefully (logging once and continuing without 500s) until applied on EC2.

To roll this back, deploy `3e64bbe40794e1d0541d46ebc1aea8a31ab567dd` and reload. To drop the added archive tables after rollback, apply the matching `.down.sql` migration with approval.

# Race purse and claiming price

Pre-merge `main` on 2026-12-17 was `dfd630a180e61062a05d54d6438788b24e850fe7`. This release adds the purse and claiming price to race lists, race detail, entries, results, and the FormFav dashboard. They come from FormFav `prizeMoney`, Equibase `purse_usd` and per-runner `claim_price_usd`, and The Racing API `prize` plus unambiguous claiming conditions. The apprentice weight `claim` stays separate.

Migration `migrations/202612260012_race_purse_and_claiming.sql` is not applied by deploy. If it is missing, the money writes are skipped and the endpoints still answer with the new fields null.

To roll this back, deploy `dfd630a180e61062a05d54d6438788b24e850fe7` and reload. To remove the added columns, with approval, after this code is no longer deployed: apply `migrations/202612260012_race_purse_and_claiming.down.sql`.

# Dashboard growth automation

Pre-merge `main` on 2026-12-17 was `d9b04f2bce00b09f82e7051a915b032ba6bb7e98`. This release adds horse-follow pushes, the Monday racing digest, the dashboard visit and checklist routes, and public horse share cards.

Migration `migrations/202612270001_dashboard_growth_automation.sql` is not applied by deploy. It adds the `horse_discovery` and `weekly_racing_digest` notification categories, plus `member_dashboard`, `horse_discovery_receipts`, `weekly_digest_sends`, and `horse_shares`. The API still answers if those tables are missing.

`WEEKLY_DIGEST=off` stops the Monday digest without a deploy. Horse-follow prompts and the share cards have no separate switch.

To roll this back, deploy `d9b04f2bce00b09f82e7051a915b032ba6bb7e98` and reload. Prompts, the digest, `/api/dashboard/growth`, and `/api/public/horses` share cards go away. Alerts already saved stay in `chat_alerts` until someone applies `migrations/202612270001_dashboard_growth_automation.down.sql` after this code is no longer deployed. That down file removes those two notification kinds and drops the new tables. It does not touch other alerts.

# Sale-Day Shortlist workbook

`SALE_SHORTLIST_PRICE_CENTS` defaults to `4900` ($49 per sale workbook). That price is Stayblz pricing for the workbook. Creating a workbook stores a row in `paid_feature_consents` and requires a saved card or US bank account. It does not send a charge to the processor. If no method is on file, `POST /api/auctions/:auctionId/shortlist-workbooks` answers 402 `PAYMENT_METHOD_REQUIRED` with `setupUrl` `/billing/methods`.

Migration `migrations/202612260010_sale_shortlist_workbooks.sql` is not applied. It creates `paid_feature_consents` if `202612260008_paid_feature_consents.sql` has not created it yet, and otherwise widens that table's feature and billing-unit checks so `sale_shortlist_workbook` and `per sale workbook` are allowed next to texting, bank linking, collections, and mailed checks. It also adds `sale_shortlist_workbooks` and `sale_shortlist_items`. To remove the workbook tables, with approval, after this code is no longer deployed: apply `migrations/202612260010_sale_shortlist_workbooks.down.sql`. That drops the two workbook tables, deletes consent rows whose `feature_key` is `sale_shortlist_workbook`, and puts the shared checks back to the 008 list. It does not drop `paid_feature_consents`.

# Bank linking

`FEATURE_BANK_LINK` is off unless it is exactly `on`. Missing, empty, `ON`, or `true` leaves it off. `GET /api/features` reports `bankLink`. While it is off, `/api/workspace/billing/bank` answers 404. The Plaid webhook at `POST /api/plaid/webhook` answers `{ received: true, ignored: "off" }` and does not sync. Owners and managers are the only roles that can see a stable's bank when the flag is on. Members get 403. Turn the flag on or off by hand with Actions → "Toggle Bank Link (Plaid) Feature Flag" (`.github/workflows/toggle-bank-link.yml`). The default run is `status`, which prints whether the Plaid and bank-token settings are set and does not change `.env`. Turning the flag on is refused when `PLAID_CLIENT_ID`, `PLAID_SECRET`, or `BANK_TOKEN_ENC_KEY` is missing. The workflow never prints secret values.

The access token is encrypted with AES-GCM. The key is `BANK_TOKEN_ENC_KEY` (32 bytes, base64) from the environment. Plaid uses `PLAID_CLIENT_ID`, `PLAID_SECRET`, `PLAID_ENV` (sandbox when unset), and `PLAID_WEBHOOK_URL`. None of those values belong in the repo. The token is never returned to the browser and is not written to the log.

A link token or a token exchange without `consentAccepted: true` is refused. When a bank is saved, `bank_items.consent_accepted_at` and `consent_accepted_by` record that acceptance.

Migration `migrations/202612260002_bank_link.sql` is not applied. It adds `bank_items`, `bank_accounts`, `bank_transactions`, and `bank_rules`. `migrations/202612260005_bank_link_consent.sql` is also not applied. It adds the two consent columns. To remove them, with approval, after the flag is off: apply `migrations/202612260005_bank_link_consent.down.sql`, then `migrations/202612260002_bank_link.down.sql`.

# Public auction calendar

`/api/auction/sales` lists Thoroughbred and Quarter Horse sales that have a date and either are still ahead or already have horses or a results link. A past sale with neither stays in the database and off that list. `GET /api/auction/sales/:id` still returns it. A pass every 24 hours reads each house's public page, updates dates and links, and keeps the verified row when a site does not answer. `AUCTION_CALENDAR=off` stops the timer. `POST /api/admin/auction/calendar` runs one pass. The extra columns and `auction_calendar_runs` come from `migrations/202612260009_public_sale_calendar.sql`, which is not applied from here. The down file drops that log and those columns. Sales and hips stay.

House website, phone, email, and address are served from the verified contact list in the API. `migrations/202612260011_auction_house_contacts.sql` adds those columns and is not applied. Its down file drops only those columns.

# Mating check: mares from My horses

`FEATURE_MATING_MARE_INVENTORY` defaults on. Set it to `off` and restart the API. `GET /api/my-horses/mares` then answers 404, and `GET /api/features` reports `matingMareInventory: false`. The mating check goes back to typing a mare in (and saved My mares). No tables or columns were added.

The list returns each horse id once. A mare who is both owned and co-owned is not repeated. That dedupe has no migration. Revert the mares-list squash on `main` and deploy to put the repeated row back.

# Pulling a care-network feature back

Each feature has its own switch. Unset means on. Set the variable to `off` and restart the API. That feature's routes answer 404, and its fields are left out of horse and barn responses. The other features keep working. Nothing is deleted.

`GET /api/features` returns each switch so the website can hide the matching screens. The mating-check inventory switch is listed at the top of this file.

| Feature | Env var | What switches off |
|---|---|---|
| Ownership states | `FEATURE_OWNERSHIP_STATES` | Claims, staff claim decisions, staff breed changes, registry ingest, and the horse fields `registryDocumented`, `owned`, `disclaimer`, and barn `ownerClaim` |
| Transfers | `FEATURE_TRANSFERS` | Reading, starting, confirming, disputing, and settling a transfer, and the staff transfer queue |
| Breed confirmation | `FEATURE_BREED_CONFIRMATION` | Certificate upload, the registry inbox address, inbound registry mail, and the fields `breedConfirmed`, `breedConfirmationNeeded`, `breedConfirmStatus`, and `breedConfirmReason` |
| Registry memberships | `FEATURE_REGISTRY_MEMBERSHIPS` | Saved memberships, member vs non-member filing fees, renewal cost, and the expiry bell |
| Registry filings | `FEATURE_REGISTRY_FILINGS` | The form list (Quarter Horse or Thoroughbred name, document title, confirmed fee or null, AQHA rush when published), drafts, uploads, and marking a form submitted or confirmed |
| Registry document center | `FEATURE_REGISTRY_DOCUMENT_CENTER` | The breed-scoped document catalog, PDF prefill, filing status, and the private horse document vault |
| Stallion breeding report | `FEATURE_STALLION_BREEDING_REPORT` | Preparing an AQHA stallion breeding report or a Jockey Club Report of Mares Bred, agent approval, and the public exists flag |
| Workout videos | `FEATURE_WORKOUT_VIDEOS` | Los Alamitos workout clips, the YouTube allowlist, and `/api/tv/workouts` |
| Workout horse index | `FEATURE_WORKOUT_HORSE_INDEX` | Unclaimed workout-name stubs, their follows, and `/api/workout-horses` |
| Filing wizard | `FEATURE_FILING_WIZARD` | The filing wizard on the website. No routes or tables of its own |

To hide workout videos without deleting them, set `FEATURE_WORKOUT_VIDEOS=off` and restart. Those routes then answer 404. One source can be hidden on its own with `WORKOUTS_SOURCE_LOSALAMITOS=off` or `WORKOUTS_SOURCE_YOUTUBE=off`, or with the admin source toggle. A single clip can be hidden without turning the source off.

To remove the tables, with Jason's approval, after the flag is off and the routes are no longer deployed: apply `migrations/202612120009_workout_videos.down.sql`. It drops the workout tables. It does not delete stored video files or the `workout` notification kind. Keep the down file.

`migrations/202612130001_workout_ingest_errors.sql` adds `workout_ingest_state.last_error` and `workout_clips.horse_name`. Its down file drops those columns only. Run that down before the workout-videos down file. The staff route `POST /api/admin/workouts/ingest` goes away with the workout-videos code. Nothing else is deleted.

To hide the workout horse index, set `FEATURE_WORKOUT_HORSE_INDEX=off` and restart. `/api/workout-horses` then answers 404 and ingest does not create stubs. Staff `GET /api/admin/workout-videos/name-reviews` also answers 404. To remove it, with Jason's approval, after the flag is off: apply `migrations/202612130004_workout_horse_index.down.sql`. It drops the index horses, their follows, the near-name review queue, and the clip pointer. Confirmed links on Stayblz horses stay.

`migrations/202612130006_workout_clip_horse_stub_idx.sql` adds an index on `workout_clip_horses.workout_index_horse_id` and the `workout_horse_page` function the horse page reads. It is applied. Its down file drops the function and the index only. Run that down before the workout-horse-index down file, and only after the horse-page route is no longer deployed.
`FEATURE_FILING_WIZARD` defaults on. Set it to `off` and restart the API. `GET /api/features` then reports `filingWizard: false`. Nothing is deleted.

To take breeding reports off without dropping data, set `FEATURE_STALLION_BREEDING_REPORT=off` and restart. The stallion report routes and `GET /api/public/stallions/:id/breeding-report` then answer 404.

To remove the breeding-report tables, with Jason's approval, after that flag is off and those routes are no longer deployed: apply `migrations/202612120007_stallion_breeding_reports.down.sql`. It drops `breeding_report_agents` and `breeding_reports` only. Keep the down file. Do not run it while the breeding-report code is still serving.

To take the document center off without dropping data, set `FEATURE_REGISTRY_DOCUMENT_CENTER=off` and restart. `GET /api/my-horses/:id/registry-documents` and `GET /api/my-horses/:id/documents` then answer 404.

To remove the document-center tables, with Jason's approval, after that flag is off and the new routes are no longer deployed: apply `migrations/202612120006_registry_document_center.down.sql`. It drops `registry_document_filings` and `horse_documents` only. It does not touch `owner_horse_papers`. Keep the down file. Do not run it while the document-center code is still serving.
Sending a horse to a trainer, vet, or farrier is not behind one of these switches.

`migrations/202612140003_care_record_grants.sql` adds `care_providers.record_ids`. A provider's record list is limited to those ids. Apply it with the API that reads the column. Its down file drops only that column. Do not run the down file while that API is still serving. `GET /api/horses/:id/care` and `GET /api/provider-invites/horses` answer 404 when `FEATURE_OWNERSHIP_STATES` is off. The record filter itself stays on, so turning the flag off does not hand a provider every care note.

## Switch one feature off

1. On the API host, set that one variable to `off`. Leave the others unset.
2. Restart the API.
3. Check `GET /api/features`. Only that boolean is false.

Example: `FEATURE_TRANSFERS=off`

## Switch everything in this release off

Set all five variables to `off` and restart. The new screens disappear. Horses, barns, and the rest of Stayblz stay as they were.

## Remove the release completely

Do this only with Jason's approval. Care-network migration `202612120005_care_network.sql` is already applied on production. Do not apply it again.

1. Revert the squash commit of this pull request on `main` and deploy that API. The flags are then gone with the code, so do not leave the new routes running against a database that still has the tables, and do not drop the tables while the new code is still running.
2. Apply `migrations/202612120005_care_network.down.sql` to the database. It deletes the `care` alerts, drops the tables this release added, and drops the columns it added on `owner_horses` and `member_horses`. It does not drop or rename columns that existed before this release.
3. Reload the API schema cache (the down file sends that notice).

The forward test suite does not run `*.down.sql`.

## Auction catalog pages

`FEATURE_AUCTION_ARCHIVE` defaults on. Set it to `off` and restart the API. `GET /api/horses/:id/catalog-pages` and `GET /api/public/racing/horses/:id/catalog-pages` then answer 404, and `GET /api/features` reports `auctionArchive: false`. Sale results and the private catalog PDFs stay.

Apply, after the auction archive migration:

`migrations/202612130005_auction_catalog_pages.sql`

Undo, with Jason's approval, after the flag is off and those routes are no longer deployed:

`migrations/202612130005_auction_catalog_pages.down.sql`

The down file drops `auction_catalog_pages` only. It does not delete hips, results, or files in `auction-catalogs`.

## Catalog search and search alerts

`FEATURE_AUCTION_ARCHIVE` also covers catalog search. Set it to `off` and `GET /api/search/catalog`, `POST /api/search/alerts`, and `POST /api/catalog-pages/:id/horse` answer 404. The racing and community searches stop adding a catalog group.

Apply, after the catalog-pages migration:

`migrations/202612130006_auction_catalog_search.sql`

Undo, with Jason's approval, after the flag is off:

`migrations/202612130006_auction_catalog_search.down.sql`

The down file drops the search index and `search_alerts`, and the `search` notification kind. It does not delete catalog pages or horses.

## Catalog lookup and pay-per-page

`FEATURE_CATALOG_LOOKUP` is off unless it is exactly `on`. Off, `GET /api/catalog-hips/:id/page`, the unlock and confirm routes, and hip-index hits on catalog search stop. Suggested matches disappear from a horse's catalog pages. Pages already stored stay.

`FEATURE_CATALOG_PAYWALL` is off unless it is exactly `on`. Off means a page that passes the accuracy gate is free and Stripe is not called. On, the price is `CATALOG_PAGE_PRICE_CENTS` (default 1500) plus the card fee of 3.9 percent plus 30 cents, the same half-up rule as `billing_rate`. Fifteen dollars is a fee of 89 cents, total $15.89. The card is captured only after the gate accepts the page and font emphasis is known. A page whose emphasis cannot be read is shown free, with a note to see the official catalog, and is never charged. A failed fetch or a mismatch returns the official link and does not charge.

Unlock checkout (branch `cursor/catalog-unlock-start-7cce`): `POST /api/catalog-hips/:id/unlock` starts a PaymentIntent and returns the checkout quote. `POST /api/catalog-hips/:id/settle` captures only if the page is found. Revert the squash commit to restore the previous unlock handler. No migration. Restricted Stripe keys are accepted for catalog PaymentIntents; confirm the live restricted key can write PaymentIntents.

Apply, after catalog search:

`migrations/202612140001_catalog_hip_index.sql`

`migrations/202612140002_catalog_page_purchases.sql`

Undo, with Jason's approval, after the lookup flag is off:

`migrations/202612140002_catalog_page_purchases.down.sql`

`migrations/202612140001_catalog_hip_index.down.sql`

The down files drop the hip index, suggestions, purchases, and the checksum columns on catalog pages. They do not delete catalog pages or horses.

## Online catalog resolve

`FEATURE_CATALOG_LOOKUP` still gates the lookup. Set `CATALOG_RESOLVE_ONLINE` to `off` and restart the API. The sale index still answers, and the server stops fetching Fasig Digital and printed Fasig books. Cached rows stay until the down migration runs. A CDN 403 on robots.txt does not block a host. A captcha page, a 401, or a 429 does. Equibase is not requested.

Apply, after the hip index:

`migrations/202612150001_catalog_resolve.sql`

Undo, with Jason's approval, after online resolve is off:

`migrations/202612150001_catalog_resolve.down.sql`

The down file drops the fetch cache and the name, image, and covering-sire columns on the hip index. It does not delete catalog pages, user accounts, or horse records.

## Stayblz catalog page

`FEATURE_CATALOG_ANY_HORSE` is off unless it is exactly `on`. Off means `GET /api/catalog/built` answers 404. The sale index and the online resolver keep working. Set it to `off` and restart to hide the built page. Nothing is deleted.

A bare `GET /api/catalog/built?name=` that matches more than one horse (distinct by sire, dam, and foal year) returns `{ choose: [{ name, sire, dam, foalYear, breed, hipId }] }` and no pedigree. The same call with `sire`, `dam`, and `year`, or with `hipId`, opens that horse. One match is the catalog page, as before.

How the page is made (`src/lib/auction/catalogBuilt.ts`): find the horse's hip in `auction_hip_index` (thoroughbred only), read the official PDF through `catalogFetch` (robots.txt, one request at a time), and build the page from its words. The printed page decides who the horse is. It is the horse's own page when the printed name matches, or when it was sold unnamed and the sire, dam, and foal year all match. A relative's page gives a "Suggested match · Not verified". Otherwise the answer is 404 `catalog_not_on_file`. A sale site that does not answer is 503 `catalog_busy`. With `FEATURE_CATALOG_PAYWALL=on` it answers 403, because paid pages are opened from their sale.

Read pages are kept in `catalog_built_pages` for 7 days, at most 3,000 of them. A parsed hip is `hip:v3:<house>:<sale>:<hip>`. The page Stayblz shows is `stayblz:v13:<house>:<sale>:<hip>`. Deleting rows there is safe: the page is read again. Raise the version after a change to the builder that must replace saved pages.

Black type is taken from the PDF font. When the font weight cannot be read, the page is plain text, `status` is `emphasis-unknown`, and it is not charged. Two catalogs that cover one section must agree. A newer catalog that only adds produce or earnings is kept, with both dates. A real disagreement, a missing catalog date, or a Keeneland row that still has no dam (`shifted-index`) returns `status` `blocked` and the official link only.

### Go live

Do this after this change is on the server. Do not turn the paywall on. Quarter Horse books stay off until those catalogs are complete.

1. Deploy this API. No migration.
2. Run `.github/workflows/catalog-relaunch.yml` by hand (or `.github/workflows/catalog-flags-on.yml` with `quarter_horse` left false). That sets `FEATURE_CATALOG_LOOKUP`, `FEATURE_CATALOG_ANY_HORSE`, and `CATALOG_RESOLVE_ONLINE` to `on`, sets `FEATURE_QH_CATALOGS` to `off`, and deletes any `FEATURE_CATALOG_PAYWALL` line.
3. Reload is part of that workflow. Then `GET /api/features` should report `catalogLookup: true`, `catalogAnyHorse: true`, `qhCatalogs: false`, and `catalogPaywall: false`.
4. Open one known hip and one horse that is only on a sibling's page. An `ok` page shows each section's `source.sourceUrl`, `source.date`, and `asOfLabel`. An `emphasis-unknown` page is free and names the official catalog. A `blocked` page has no pedigree text.

To pull the catalog back, run `.github/workflows/catalog-flags-off.yml`. It sets lookup, any-horse, Quarter Horse catalogs, and online resolve to `off` and deletes `FEATURE_CATALOG_PAYWALL`. Nothing is deleted from the database.

Apply, after catalog resolve:

`migrations/202612150002_catalog_any_horse.sql`

Undo, with Jason's approval, after the flag is off:

`migrations/202612150002_catalog_any_horse.down.sql`

The down file drops `catalog_built_pages` and `catalog_sale_history` only. It does not delete user accounts, horse records, or auction catalog pages.

## Quarter Horse catalogs

A Quarter Horse page fills the pedigree chart from the printed columns. The foaling line is only the date, color, and sex. The 4th dam is listed once. This is a parser change. It needs no migration and no flag change. Undo by deploying the previous API.

`FEATURE_QH_CATALOGS` is off unless it is exactly `on`, and `CATALOG_RESOLVE_ONLINE` must also be exactly `on`. Off means catalog search does not read Quarter Horse hips and does not fetch those books. Thoroughbred search is unchanged. Set either flag to anything other than `on` and restart.

Apply, after the Stayblz catalog page migration:

`migrations/202612160001_qh_catalogs.sql`

Undo, with Jason's approval, after the flag is off:

`migrations/202612160001_qh_catalogs.down.sql`

The down file drops `catalog_qh_pages`, deletes Quarter Horse rows from the hip index, and drops the breed, sale year, and page columns. It does not delete user accounts, horse records, or thoroughbred catalog pages. Heritage and Ruidoso stay in the house list.

Loading the books: the server reads them by itself only when `pdftotext` (poppler-utils) is installed on it; otherwise it logs `[qh-catalogs] … pdftotext is not installed here`. Any computer with `pdftotext` and the production `.env` can load them instead: put the PDFs in one folder, then

```
npm run build
QH_CATALOG_DIR=<folder> node scripts/qh-catalog-index.cjs         # counts only
QH_CATALOG_DIR=<folder> node scripts/qh-catalog-index.cjs --yes   # saves; running it again updates the same rows
```

## Keeneland mixed-sale rows

Keeneland's January and November books were first indexed as "Name, year" | sire, without the dam. `listedHorse()` in `src/lib/auction/facts.ts` reads such a row the right way round everywhere. `scripts/catalog-mixed-sales-repair.cjs` also puts the saved rows right, with the dam from each horse's own page in the public book: a dry run unless `--yes`, and it first saves the old rows to `hip-index-before-<time>.json` in `CATALOG_BOOK_DIR`. To undo, upsert that file into `auction_hip_index` by `id`. A row that is still in that old form, and whose printed page does not name the dam, is `status` `blocked` with the official link. It is not given the sire column as a 1st dam.

## Live catalog flags

On Dec 15, 2026 the catalog was pulled back on the live server. `.github/workflows/catalog-flags-off.yml` sets `FEATURE_CATALOG_LOOKUP`, `FEATURE_CATALOG_ANY_HORSE`, `FEATURE_QH_CATALOGS`, and `CATALOG_RESOLVE_ONLINE` to `off`.

To bring thoroughbred pages back, run `.github/workflows/catalog-relaunch.yml`. It turns on `FEATURE_CATALOG_LOOKUP`, `FEATURE_CATALOG_ANY_HORSE`, and `CATALOG_RESOLVE_ONLINE`, sets `FEATURE_QH_CATALOGS` to `off`, and deletes `FEATURE_CATALOG_PAYWALL`. `.github/workflows/catalog-flags-on.yml` does the same unless its `quarter_horse` input is true. Leave that input off until the Quarter Horse books are complete. `catalog-flags-on.yml`, `catalog-relaunch.yml`, and `catalog-lookup-on.yml` run only when someone starts them. Do not put `FEATURE_CATALOG_PAYWALL` back until Stripe is charging for these pages.

To turn those three off, edit `~/stayblz-backend/.env`. Set `FEATURE_CATALOG_ANY_HORSE`, `FEATURE_QH_CATALOGS`, and `CATALOG_RESOLVE_ONLINE` to `off`, or delete those lines, then reload:

```
cd ~/stayblz-backend
pm2 reload ecosystem.config.cjs --update-env
pm2 save
```

`FEATURE_CATALOG_ANY_HORSE` and `FEATURE_QH_CATALOGS` stay off when the line is missing. Online Fasig fetches stop only when `CATALOG_RESOLVE_ONLINE` is `off`. Deleting that line turns Quarter Horse catalogs off and leaves online resolve on. Do not put `FEATURE_CATALOG_PAYWALL` back until Stripe is charging for these pages. Lookup stays off until `catalog-relaunch.yml` (or `catalog-flags-on.yml` with Quarter Horse catalogs left off) is run by hand.

## Nominations calendar

`FEATURE_NOMINATIONS_CALENDAR` is off unless it is exactly `on`. Off means a signed-in caller gets 404 from `/api/nominations` and `/api/admin/nominations`, and `GET /api/features` reports `nominationsCalendar: false`. Set it to `off` or delete the line, then reload:

```
cd ~/stayblz-backend
pm2 reload ecosystem.config.cjs --update-env
pm2 save
```

## Nomination bulk verify and search

`NOMINATIONS_BULK_VERIFY` is off unless it is exactly `on`. Off means a signed-in admin gets 404 from `GET /api/admin/nominations/drafts`, `POST /api/admin/nominations/verify-bulk`, and `POST /api/admin/nominations/unverify-bulk`. `GET /api/features` reports `nominationsBulkVerify: false`. Member search (`GET /api/nominations/races` and `GET /api/nominations/filters`) stays with the nominations calendar flag. Set the bulk line to `off` or delete it, then reload:

```
cd ~/stayblz-backend
pm2 reload ecosystem.config.cjs --update-env
pm2 save
```

The columns can stay. To remove them, with Jason's approval, after the bulk flag is off and this API is no longer deployed: apply `migrations/202612230001_nomination_bulk_search.down.sql`. It drops the verify-batch tables, `nomination_tracks.slug`, `nomination_races.state`, and `verified_at` on races and deadlines. It does not delete races, deadlines, documents, or tracks.

The tables can stay. They are additive. To remove them, with Jason's approval, after the flag is off and these routes are no longer deployed: apply `migrations/202612200001_nominations_calendar.down.sql`. It drops the nominations tables, including reminder prefs, sent rows, extra reminders, race-day events, event reminder rows, official document rows, and owner document rows. `series_key` is on `nomination_races` and goes away with that table. It drops the private `nomination-documents` storage bucket when that table exists. It drops the `state_bred`, `in_foal_to`, and `cover_date` columns on `owner_horses`. It removes the `nomination` notification kind only when no alert uses it. It does not delete horses, accounts, catalog rows, or files that were already removed with their rows.

## Nomination mail

`FEATURE_NOMINATION_MAIL` is off unless it is exactly `on`. Missing, empty, `ON`, or `true` leaves it off. `GET /api/features` reports `nominationMail`. While it is off, a signed-in caller gets 404 from `GET /api/nominations/mail/quote`, `POST /api/nominations/mail`, `GET /api/nominations/mail/:id`, the PostGrid webhook, and `GET /api/admin/nominations/mailings`. No charge is opened and no cheque is created.

Turn it on by hand with `.github/workflows/nomination-mail-flag-on.yml` (`Turn on nomination mail`). To turn it off, run `.github/workflows/nomination-mail-flag-off.yml` (`Turn off nomination mail`), or set `FEATURE_NOMINATION_MAIL` to anything other than `on`, or delete it, and reload:

```
cd ~/stayblz-backend
pm2 reload ecosystem.config.cjs --update-env
pm2 save
```

`POSTGRID_API_KEY` and `POSTGRID_BANK_ACCOUNT_ID` stay in the server environment. They are not in this repo. Delete those lines to stop new cheques. `POSTGRID_WEBHOOK_SECRET` checks the PostGrid signature. Without it, the webhook answers 400 and changes nothing.

The table can stay. To remove it, with Jason's approval, after the flag is off and these routes are no longer deployed: apply `migrations/202612250004_nomination_mailings.down.sql`. It drops `nomination_mailings`. It does not delete horses, races, payees, or other payments.

## Nomination pay

`FEATURE_NOMINATION_PAY` (the fill-and-mail kit) and `NOMINATION_CHECKS` (the payment hook) are off unless each value is exactly `on`. Off means a signed-in caller gets 404 from those routes, and `GET /api/features` reports `nominationPay: false` and `nominationChecks: false`. No payment processor is called. Set either line to `off` or delete it, then reload:

```
cd ~/stayblz-backend
pm2 reload ecosystem.config.cjs --update-env
pm2 save
```

`NOMINATION_CHECK_FEE_CENTS` is the Stayblz fee in cents, copied onto a payment row when one is opened. Delete the line and new rows record no fee. It does not change rows already written.

The tables can stay. To remove them, with Jason's approval, after both flags are off and these routes are no longer deployed: apply `migrations/202612220001_nomination_pay.down.sql`. It drops `nomination_payments`, `nomination_filled_forms`, and `nomination_form_templates`, and drops `verified_at` on `nomination_payees`. It does not delete horses, races, official forms, or payee rows.

## Nomination reminder leads

`nomination_reminder_prefs.days_before` may include 2 and 0 as well as 14, 7, and 1. The column default is still `{14,7,1}`. Sent payment reminders may use steps `d2` and `d0`. To put the old check back, with Jason's approval, after this API is no longer deployed: apply `migrations/202612240001_nomination_reminder_days.down.sql`. It removes 2 and 0 from stored lists, deletes `d2` and `d0` sent rows, and restores the 14, 7, and 1 check. It does not delete accounts or nominations.

## Nomination schedule markers

No flag and no migration. My schedule lists the next verified payment for a race when the horse is eligible, grouped as one row per deadline with `eligibleHorses`. Week is today through 7 days ahead. The month window is today through 30 days ahead. Unpaid is nominated and not yet paid. `month=YYYY-MM` is the calendar month, and a date before today is `passed`. A horse with no breed or no foaling year is counted in `skipped` and is not suggested.

To roll back, deploy the previous API commit and reload. The schedule goes back to pointed horses and expected foals only. No tables change.

## Track photo upload

`FEATURE_TRACK_PHOTO_UPLOAD` is off unless it is exactly `on`. Missing, empty, `ON`, or `true` leaves it off. `GET /api/features` reports `trackPhotoUpload`. While it is off, `POST` and `DELETE /api/nominations/tracks/:id/photo` answer 404 and the track pages keep the seed photo. An admin (the role the person is acting with) can upload a JPG, PNG, or WebP up to 10 MB, with an optional credit and an optional https source link. The file is stored the same way other member uploads are stored: the private R2 folder when that is configured, otherwise the private Supabase bucket. The page loads it from `/api/nominations/tracks/:id/photo`, which is same-origin. Removing the override deletes that row and the stored file. The page then shows the seed photo, or the pastel panel when the seed has none.

Migration `migrations/202612250006_track_photo_overrides.sql` is additive and is not applied until someone applies it. The down file drops only `nomination_track_photo_overrides`. Turn the flag on by hand with `.github/workflows/track-photo-upload-on.yml` (`Turn on track photo upload`). That workflow does not run the migration. To turn the upload off, set `FEATURE_TRACK_PHOTO_UPLOAD` to anything other than `on`, or delete it, and reload. Existing overrides stay in the table and are ignored until the flag is `on` again.

## Nominations hub tracks

`FEATURE_NOMINATIONS_HUB` is off unless it is exactly `on`. Missing, empty, `ON`, or `off` leaves it off. `GET /api/features` reports `nominationsHub`. While it is off, `GET /api/nominations/tracks/:id` answers 404 and `GET /api/nominations/tracks` stays the calendar track list.

The track pages are the seed `src/data/nominationHubTracks.json`. City, state, and surfaces are filled only from the English Wikipedia, with that article URL on `sources`. A photo is a Wikimedia Commons file with a free licence, or null. A horsemen link is there only when it was read from that track's own site or from the National HBPA affiliate directory. Unknown fields are null. `GET /api/nominations/tracks/:id` adds `contacts` from the track's own site, with a blank field left off. `lastVerified` is the day those links were read. `node scripts/nomination-hub-links.cjs` checks the stored https links again and does not change the file. There is no new table. Turn it on by hand with `.github/workflows/nominations-hub-flag-on.yml` (`Turn on nominations hub`). To turn the hub off, run `.github/workflows/nominations-hub-flag-off.yml` (`Turn off nominations hub`), or set `FEATURE_NOMINATIONS_HUB` to anything other than `on`, or delete it, and reload. To remove the pages, deploy the previous API commit. No database change.

## Nominations hub tracks added 2026-12-17

The seed `src/data/nominationHubTracks.json` also lists Ruidoso Downs, Zia Park, Sweetwater Downs, Wyoming Downs, and Weber Downs. Weber Downs is Ogden, Utah. Its address and UQHRA contacts were read from https://www.uqhra.com/. It has no free photo. Sweetwater Downs is the name the nominations calendar already uses, and the page is the Sweetwater Events Complex in Rock Springs. City, phone, address, and links are only what that track's own site published. A field the site did not publish stays null. Ruidoso Downs has one public-domain Commons photo. Zia Park, Sweetwater Downs, Wyoming Downs, and Weber Downs have no free photo, so those pages show pastel initials. No new table. To take these pages down, remove those objects from the seed and deploy the previous API commit.

## Nominations hub refresh

`NOMINATIONS_HUB_REFRESH` is off unless it is exactly `on`. The refresh also stays idle unless `FEATURE_NOMINATIONS_HUB` is exactly `on`. `GET /api/features` reports `nominationsHubRefresh`. While the server is awake it checks once a minute and, on Monday and Thursday from 3:00 to 3:30 AM America/Denver, re-reads each track's official links. One slot runs once. A failed fetch keeps the last good value. A link that answers 404 twice in a row is hidden. The change log is `nomination_hub_refresh_changes`. The other tables are `nomination_hub_refresh_runs`, `nomination_hub_refresh_tracks`, and `nomination_hub_fields`. Migration `migrations/202612250003_nominations_hub_refresh.sql` is additive and is not applied until someone applies it. Turn the refresh on by hand with `.github/workflows/nominations-hub-refresh-on.yml` (`Turn on nominations hub refresh`) and off with `.github/workflows/nominations-hub-refresh-off.yml` (`Turn off nominations hub refresh`). To remove the refresh, set the flag to anything other than `on` and reload. To drop the tables, run `migrations/202612250003_nominations_hub_refresh.down.sql`. The track pages keep the seed.

## Nomination schedule speed

No flag and no migration. `GET /api/nominations/my-schedule` reads the member's horses in one query and the published race list in parallel with that, and remembers the published list in the API process for 15 seconds. `GET /api/nominations/regions`, `/tracks`, and `/races` send `Cache-Control: private, max-age=15`. The schedule answer stays uncached because it includes which payments are marked paid.

To roll back, deploy the previous API commit and reload. The remembered race list goes away with the process. No table changes.

## Stable Inventory cards

`FEATURE_STABLE_INVENTORY_CARDS` is off unless it is exactly `on`. Missing, empty, `ON`, or `off` leaves it off. `GET /api/features` reports `stableInventoryCards`. To turn the new Inventory card grid off, set the line to `off` or delete it, then reload:

```
cd ~/stayblz-backend
pm2 reload ecosystem.config.cjs --update-env
pm2 save
```

No tables change.

## Horse page speed

No new table. In-flight PostgREST calls are capped at 16 (`DB_REQUEST_GATE_LIMIT`) unless `DB_REQUEST_GATE` is exactly `off`. Unset, empty, and exactly `on` use the cap. `ON` or any other value leaves it off. A call that finds the cap full waits 2 seconds, then fails, instead of waiting out a 15 second hang. A read that already took 2 seconds is not tried again. PostgREST's own 503 retry is off; this process retries one fast 502/503/504. To turn the cap off, set `DB_REQUEST_GATE=off` and reload.

The horse page and the My horses list read their rows together instead of one after another. That change has no switch. To put the old round trips back, deploy the previous API commit and reload.

`migrations/202612230001_horse_workout_lookup.sql` adds indexes on `workout_clip_horses.owner_horse_id` and `workout_clip_horses.racing_horse_id`. It is not applied. The workout section works without it. Apply it with the API that reads those columns. Its down file drops only those two indexes.

## Meetings and schedule memory

No flag and no migration. `GET /api/stayblz-data/formfav/meetings` remembers each day's public meetings in the API process for 24 hours. When every FormFav call for that request fails, the last good day is sent with `stale: true`. A day that has never succeeded still answers 503. Odds and prices are not in that memory. `GET /api/nominations/my-schedule` remembers each member's answer for 60 seconds and sends it while a refresh runs. The race list it reads is the catalog memory already used by the calendar.

To roll back, deploy the previous API commit and reload. The remembered answers go away with the process. No table changes.

## Public read cache and read indexes

No flag. Public racing (`/api/public/racing-overview`, meetings, calendar, leaders, stakes, workouts, and a race day or horse), catalog recent, catalog lookup, catalog search, auction sales, the marketplace list, and the stallions directory keep a short answer in the API process: about 20 seconds fresh, then the last good answer for a few minutes while a refresh runs. A database read that hits the 15 second limit is not tried a second time. `/api/db-health` and `/api/status` read one account row instead of counting every account. `/api/catalog/recent` answers 503 `catalog_unavailable` when that read fails. It does not answer `{ recent: [] }` for a database error. An empty index still answers `{ recent: [] }`. FormFav, when a call times out after a good answer, serves that answer for 10 minutes.

The remembered answers live in the process. Deploy the previous API commit and reload to drop them. Nothing stored is rewritten.

`migrations/202612250001_read_indexes.sql` adds `auction_hip_index_recent`, `auction_sales_year_name`, and `racing_runners_race_finish`. It is not applied. The routes work without it. Apply it only with Jason's approval, with the API that reads those tables. Its down file drops only those three indexes:

`migrations/202612250001_read_indexes.down.sql`

## Stakes seasons

No migration and no flag. Track pages group stakes by the year the race runs, then by the published race year, then by the year of the last deadline when neither date nor year was published. A 2027 race whose last nomination deadline falls in 2026 stays in the 2027 season. The upcoming season is first. A past season stays on the season switcher with its payment list and any nomination the owner already saved. Those rows are read-only.

A deadline that has passed, or a race whose date is already over, cannot start a payment, a checkout, or a mailed check. The API answers 409. A past season with no open deadline is labelled Season closed. A race that has already run is labelled Ran and the month. A deadline that passed in the current season is labelled Nominations closed. A season with no official next-year form shows "dates not announced yet" and can take a reminder. It does not invent a deadline, a fee, or a payee. A purse carried forward is labelled Est. purse with the year it came from. Closed races stay out of upcoming payments and the next-30-days list.

To roll this back, deploy the previous API commit and the previous website. The extra season list leaves the track page. Saved season reminders stay in `account_events` and are no longer read. Nothing in the nomination tables is dropped.

## Nomination stakes seed

No migration. The shop and the hub track pages read `src/data/nominationStakesSeed.json` in addition to the races already in the database. Seven tracks were added to `src/data/nominationHubTracks.json` with no photo. A race already stored under the same track, name, and year keeps the stored values. Empty fields are filled from the seed in the response only. The seed is not written back to the database.

A race that exists only in that file is `seedOnly: true` and includes `formUrl` when the form has an https link. Saving it on a horse answers 200 with `{ seedOnly, formUrl }` and does not insert a nomination. A reminder on one of its deadlines is an `account_events` row (`nomination.seed_reminder`, or `nomination.seed_reminder_off` when removed). The reminder job sends it once. Those events are not nomination rows.

To roll this back, deploy the previous API commit and reload. The extra stakes and the seven track pages leave the site. Nothing in the nomination tables is dropped or rewritten. Reminder events already stored stay in `account_events` and are no longer read.

## Stallion import photos

No flag and no migration. `POST /api/stallions/import` copies a photo into the public bucket `stallion-photos` only when the body sends `rehostPhotos: true`. It replaces a photo already on that bucket only when the body sends `overrideStoredPhotos: true`. Leave both off, or omit them, and the import stores the link the way it did before. An owner-uploaded photo is still left alone. A claimed stallion is still skipped.

To roll back, deploy the previous API commit and reload. Imports stop downloading photos. Files already in `stallion-photos` stay, and a `photo_url` that already points at that bucket still loads. Nothing in the database is dropped. Do not delete objects in that bucket as part of rolling this back: other listings use them.

## House hip indexes

No new table. A daily pass, and `POST /api/admin/auction/catalogs`, read the public index for Keeneland, Fasig-Tipton, OBS, Tattersalls, Ruidoso, Los Alamitos, TQHA, and CTBA. Hips are written only when that page publishes them. A page with no index leaves the sale without new hips.

To roll this back, deploy the previous API. Hips already stored stay in `auction_hips`.

## Paid feature price approval

Migration `migrations/202612260008_paid_feature_consents.sql` is not applied by deploy. It adds `paid_feature_consents` only. Each row is the price text the person approved, the cents, the billing unit, the terms version (`2026-12-17`), and when they approved it. A later price change keeps the old row.

`GET /api/workspace/billing/feature-consents` and `POST /api/workspace/billing/feature-consents` are for any member of the active stable. The prices are Stayblz Texting (`$0.05` per text segment), Stayblz Bank & Profit Linking (`$9.00` per month per barn), Stayblz Automated Collections (`$19.00` per month per barn), and Stayblz Mailed Checks & Notices (`$2.50` per mailed item). `SMS_PRICE_CENTS_PER_SEGMENT`, `BANK_LINK_PRICE_CENTS_MONTHLY`, `AI_COLLECTIONS_PRICE_CENTS_MONTHLY`, and `POSTGRID_PRICE_CENTS_PER_ITEM` change those amounts.

Linking a bank, turning Collections autopilot on, running that autopilot, mailing a nomination, and sending a barn text each ask for a card or bank account when paywalls are on (`402 PAYMENT_METHOD_REQUIRED`, `billingMethodsPath` `/billing/methods`), then a stored approval of the current price (`402 FEATURE_CONSENT_REQUIRED`). Staff are not blocked. If the table is not there yet, those writes continue and the list says nothing is approved. They do not answer 500. A text from autopilot without that approval is sent as email instead.

To roll this back, deploy the previous API and website. Saved rows stay until someone applies `migrations/202612260008_paid_feature_consents.down.sql`, which drops only that table.

## Payment method on file

No migration. Stripe can save a US bank account (`us_bank_account`) next to a card, using the existing `billing_methods` columns. A saved bank is charged off session and stays processing until the bank settles.

Once a superadmin turns paywalls on, a plan, a purchase, a Plaid bank link, turning Collections autopilot on, and mailing a nomination each need an active card or bank account. The answer is HTTP 402 `PAYMENT_METHOD_REQUIRED`. Staff are not blocked. Paywalls off (the default, and how tests run) does not ask.

To roll this back, deploy the previous API and website. Saved bank rows stay in `billing_methods` and can still be removed from Billing.

## Collections assistant

`FEATURE_AI_COLLECTIONS` is off unless the value is exactly `on`. `/api/features` then sends `aiCollections: false`, and the Invoices page hides Collections. The hourly autopilot tick does not start.

Migration `migrations/202612250008_ai_collections.sql` is not applied by deploy. It adds `billing_collection_settings` and `billing_collection_events` only. It does not change `billing_invoices`. To remove those tables after this API is no longer deployed, apply `migrations/202612250008_ai_collections.down.sql`.

Drafts use `ANTHROPIC_API_KEY` when it is already set for stallion writing. No new key is required. `COLLECTIONS_AI_MODEL` is optional. With no key, the reminder is the factual draft and is not sent to a model.

Autopilot stays off for each barn until that barn turns it on. Imported invoices (`source = imported`) and held invoices are skipped unless that barn includes them. A paid invoice, or any succeeded payment on it, is skipped. Quiet hours default to 8:00 PM–8:00 AM America/Denver.

To roll back, set `FEATURE_AI_COLLECTIONS` to anything other than `on`, reload the API, and deploy the previous website. Saved notes stay in the two new tables and are no longer read.

## Inventory trainer details

No new table. A barn's trainer notes live on the existing `member_horses.inventory` JSON, under `trainer`. `PATCH /api/inventory/:id/trainer` is for that stable's owner or manager. Members of the stable can read it. Another stable cannot. Private notes are stored and are not emailed.

A linked owner's horse can add registration, color, pedigree, and the line "Registry papers on file" when that horse is `registry_documented`. The page never says "Verified owner".

To roll back, deploy the previous API commit and the previous website. Saved `trainer` objects stay in `inventory` and are no longer read. Nothing is dropped.

## Texting

`FEATURE_SMS` is off unless the value is exactly `on`. `/api/features` then sends `sms: false`, and the barn office hides texting.

Migration `migrations/202612260007_sms_telnyx.sql` is not applied by deploy. It adds `stable_sms_numbers`, `sms_opt_outs`, `sms_messages`, and `sms_usage_charges`. A STOP reply is stored for that barn's number only. To remove the tables after this API is no longer deployed, apply `migrations/202612260007_sms_telnyx.down.sql`.

Sends use `TELNYX_API_KEY`, `TELNYX_MESSAGING_PROFILE_ID`, and the barn's own `from_e164`. A barn with no assigned number is refused. `TELNYX_PUBLIC_KEY` checks the webhook. No key is stored in the repo.

To roll back, set `FEATURE_SMS` to anything other than `on` and deploy the previous API and website. Saved rows stay and are no longer read.

## Dam's sire

`owner_horses.dam_sire` is a nullable name, up to 80 characters, the same limit as sire and dam. The horse read returns it as `damSire`. A save that leaves `damSire` out does not change it. To remove the column, with Jason's approval, after this API is no longer deployed: apply `migrations/202612210001_horse_dam_sire.down.sql`. It drops only that column.

## Billing: dispute money with Stripe

Nothing to switch off. These run only while `BILLING_PROVIDER=stripe`. With the test processor (the default), no dispute money is moved and these functions are never called.

Apply, after the billing migrations and before setting `BILLING_PROVIDER=stripe`:

`migrations/202612120004_billing_dispute_transfers.sql`

`migrations/202612140004_billing_dispute_retries.sql`

Undo, with Jason's approval, after `BILLING_PROVIDER` is no longer `stripe` and that API is no longer deployed:

`migrations/202612140004_billing_dispute_retries.down.sql`

`migrations/202612120004_billing_dispute_transfers.down.sql`

The first puts the earlier dispute functions back. The second drops the record of dispute money moves. Any dispute still open then has to be matched by hand between the stable's Stripe account and the books. Disputes, the books and billing events stay.

## Server feature flags (`ops/server-flags.env`)

`ops/server-flags.env` is the desired production value of each listed `FEATURE_*` or `ENABLE_*` flag. A merge to `main` that changes that file runs Apply server flags after Deploy to EC2 finishes. The workflow can also be run by hand.

To roll a flag back, set its value to `off` in `ops/server-flags.env` and merge that change. The apply workflow writes `off` into the server `.env`, reloads pm2 with `--update-env`, saves pm2, checks `/api/health`, and prints `/api/features`.
