# Production configuration

Where each Stayblz setting lives, and what it should be. Values are placeholders; real keys live only
in the hosting dashboards and local `.env` files (never in git, notes or chat).

Website: **https://stayblz-app.com** (Vercel). API: `https://stayblz-backend.onrender.com`, reached by the
browser only through the same-origin proxy `https://stayblz-app.com/api/*` (`vercel.json`).

## API environment (Render → Environment)

| Variable | Production | Local `.env` | Notes |
| --- | --- | --- | --- |
| `NODE_ENV` | `production` | `development` | Render also sets `RENDER=true`; the app treats either as production (Secure cookies, HSTS, demo login off). |
| `FRONTEND_URL` | `https://stayblz-app.com` | `http://localhost:5173` | Exact origins, comma-separated. Only these may send sign-in and other write requests. |
| `AUTH_SITE_URL` | `https://stayblz-app.com` | `http://localhost:5173` | Where email redirects point. Defaults to the first `FRONTEND_URL`. |
| `SUPABASE_URL` | production project URL | a **development** project URL | Local `.env` currently points at production; see "Risks". |
| `SUPABASE_SECRET_KEY` | secret key | secret key | Server only. |
| `DB_REQUEST_GATE` | leave unset | leave unset | Unset caps in-flight PostgREST calls at 16. Exactly `on` is the same as unset. Exactly `off` removes the cap. |
| `SUPABASE_PUBLISHABLE_KEY` | publishable key | optional | Used for user-facing auth calls instead of the secret key. |
| `REQUIRE_STAFF_MFA` | `true` once staff have 2-step login | `false` | |
| `API_RATE_LIMIT_PER_MINUTE` | unset (1200) | unset | |
| `TRUST_PROXY` | `1` on EC2 (nginx in front) | unset | Number of proxies whose `X-Forwarded-For` is trusted. Unset = Render behaviour (1 on Render, else none). |
| `STAYBLZ_PROXY_SECRET` | 64 hex characters, **same value in Vercel** | unset | Vercel stamps it on `/api` requests so the API can trust the visitor address. Steps: `docs/security.md`. |
| `STAYBLZ_PROXY_REQUIRED` | `true` only after the secret works for a day | unset | Refuses calls that skip the website (health/status still answer). |
| `ENABLE_PUBLIC_DEMO`, `DEMO_ADMIN_PASSWORD` | **unset** | unset | Ignored on Render anyway. |
| `DATABASE_URL` | **unset** | release tooling only | Not read by the API. |
| `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_ENDPOINT`, `R2_BUCKET_PRIVATE`, `R2_BUCKET_PUBLIC` | Suprah's values (not yet on Render) | copied from `suprah-backend/.env` | Cloudflare R2, shared with Suprah; Stayblz only uses keys under `stayblz/`. Unset = R2 off. See `r2-storage.md`. |
| `R2_PUBLIC_URL` | unset until Suprah's live public address is known | empty | Suprah's local r2.dev value no longer resolves (2026-11-15). Only public-bucket links need it. |
| `PUSH_VAPID_PUBLIC_KEY`, `PUSH_VAPID_PRIVATE_KEY`, `PUSH_CONTACT` | **MISSING on EC2 (and on gope before it) since 2026-11-27: add the same pair as the local `.env`** — never change them casually; check `/api/status` → `pushAlerts: "on"` (`docs/notifications.md`) | `npm run push:keys -- --write` adds a pair to `.env` | Web Push ("alerts when Stayblz is closed", `lib/push.ts`). Unset = push off; settings say so and alerts still work while Stayblz is open. Changing keys later means every device turns alerts on again. Contact defaults to `mailto:support@stayblz-app.com`. |
| `PADDOCK_TURN_KEY_ID`, `PADDOCK_TURN_KEY_TOKEN` (or `PADDOCK_TURN_URLS` + `PADDOCK_TURN_USERNAME` + `PADDOCK_TURN_CREDENTIAL`) | **Not set on EC2 (checked 2026-12-04: likely why "Paddock isn't working")** — add a Cloudflare Realtime TURN key; check `/api/status` → `callRelay: "on"` | Cloudflare dashboard → Realtime → TURN Server → Create (free up to 1,000 GB/month) | Stayblz Paddock call relay. Without it, calls between phones on mobile data / strict office Wi-Fi join but never show video or sound ("Couldn't connect" on the tile). Unset = free STUN only. |
| `PADDOCK_SECRET` | recommended (long random value) | `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` | Signs Paddock return passes. Unset = a new key per start, so after every deploy/restart admitted guests have to knock again. |
| `PADDOCK_REMINDERS` | optional (`off` stops them) | — | Every-minute meeting reminders (`lib/paddockReminders.ts`). |
| `TASK_REMINDERS` | optional (`off` stops them) | — | Team tasks due-date alerts every 15 minutes from 8 AM Utah (`lib/teamTaskReminders.ts`). |
| `PADDOCK_MAX_PEOPLE` | unset (12) | unset | People in one call, 2–16. Calls are browser to browser: video gets lighter as a room fills (`camQualityFor` in the frontend). More than 16 needs a media server (SFU). **If the server still has an old `PADDOCK_MAX_PEOPLE=8`, remove it.** |
| `AUTH_CACHE_SECONDS` | unset (30) | unset | How long a checked sign-in is remembered in memory (`lib/sessionCache.ts`); max 120, `0` = off. Saves two trips to Supabase on every signed-in request. Log out, account changes under `/api/auth` and admin suspensions clear it at once; a change made in the SQL editor applies within this many seconds. |
| `RACING_API_USERNAME`, `RACING_API_PASSWORD` | **add on Render** (the login the boss gave; it is The Racing API's, not Equibase's) | in local `.env` since 2026-11-19 | Turns on The Racing API: automatic pulls every 20 min while awake + Publishing → Data feed → Pull now (`lib/racingFeed/pull.ts`). Pro plan; no North America add-on. Never print or commit. |
| `FORMFAV_API_KEY` | set on EC2 | set | US/Canada race data (Entries & Results, Virtual Stayblz). `GET /api/status` → `raceData`: `on`, `checking` (not used yet since the start), `failing` (FormFav refuses the key), `off` (no key). Replacing it: "Changing a setting" below. |
| `RACING_API_REGIONS` | unset (every region on the plan) | unset | Optional comma list of provider regions to import (e.g. `gb,ire,fr,hk`). |
| `RACING_FEED_AUTO` | unset | unset | `off` stops the automatic pulls (manual pulls still work). |
| `RACING_FEED_LICENSED` | **unset** until the boss confirms a licence for the collected Equibase data | unset | Which *other* sources may be published: comma list (e.g. `equibase`) or `yes` for all (`lib/racingFeed/licence.ts`). The Racing API is allowed by its terms and needs nothing here. Unset = collected Equibase files import as drafts and every publish of them is refused. See `racing-data-feed.md`. |
| `STAYBLZ_PLATFORM_FEE_BPS` | unset (`100` = 1%) | unset | Stayblz's fee on a barn invoice card or bank payment, in basis points. Deducted from the barn with Stripe `application_fee_amount`. The client pays the invoice amount. |
| `STAYBLZ_PLATFORM_FEE_MIN_CENTS` | unset (`0`) | unset | Minimum platform fee in cents, still never the whole charge. |
| `STAYBLZ_PLATFORM_FEE_MAX_CENTS` | unset (no cap) | unset | Optional maximum platform fee in cents. |
| `STAYBLZ_CARD_FEE_PERCENT_BPS` | unset (`290`) | unset | Stripe card percent used to size the client card fee, in basis points. |
| `STAYBLZ_CARD_FEE_FIXED_CENTS` | unset (`30`) | unset | Stripe card fixed fee in cents, included in the gross-up. |
| `STAYBLZ_SURCHARGE_MAX_BPS` | unset (`300`) | unset | Card fee cap, 3% of the invoice. |
| `STAYBLZ_SURCHARGE_BLOCKED_STATES` | unset (`CT,MA`) | unset | Billing states that are not surcharged. |
| `STAYBLZ_PASS_CARD_FEES` | unset (on) | unset | `off` stops the client card fee for every barn until the per-barn column exists. |
| `STAYBLZ_ACH_FEE_PERCENT_BPS` | unset (`80`) | unset | ACH fee absorbed by the barn, in basis points. |
| `STAYBLZ_ACH_FEE_CAP_CENTS` | unset (`500`) | unset | ACH fee cap, $5. |
| `BILLING_PROVIDER` | `stripe` on EC2 since 2026-12-22 (was `test`). Unset still means the Stayblz test processor. | unset, or `stripe` to try Stripe with sandbox keys | Picks the payment processor (`lib/billing/provider.ts` → `PROCESSORS`). Real money needs the processor's LIVE keys **and** a superadmin's "Go live" in Billing admin; the database refuses any mismatch. If the Stripe settings below are missing or don't fit together, the API logs `[billing] processor "stripe" isn't set up` and uses the test processor instead, which can never take real money (in live mode every card payment is refused). Guide: `billing-processor-handoff.md`. Actions → "Connect Stripe billing processor" sets this to `stripe` and does not change the keys. |
| `BILLING_TEST_WEBHOOK_SECRET` | **unset** | optional (16+ characters) | Signs the test processor's webhooks (`POST /api/billing/webhook/test`). Unset = off. |
| `BILLING_SCHEDULE` | unset | unset | `off` stops the every-minute billing schedule on this server (set it on any second copy of the API). |
| `CLAIM_GAME_COMPLIMENTARY_EMAILS` | unset | unset | Optional comma-separated account emails that open Claim Game free. Admins and superadmins are already free. Unset means the list is empty. Members stay at $99/month. |
| `FEATURE_CLAIM_GAME_TRACK_TRAINERS` | unset (off) | unset | Claim Game trainer lists for a track (`GET /api/claim-game/track-trainers`). On only when exactly `on`. `/api/features` then reports `claimGameTrackTrainers: true`. Turn it on by hand with Actions → "Turn on Claim Game track trainers" (`.github/workflows/claim-game-track-trainers-flag-on.yml`). Turn it off with Actions → "Turn off Claim Game track trainers" (`.github/workflows/claim-game-track-trainers-flag-off.yml`). Neither workflow runs on push. |
| `FEATURE_CLAIM_GAME_VALUATION_V2` | unset (off) | unset | Recalibrated Claim Game commercial values and the Age & runway Stayblz Score adjustment. On only when exactly `on`. `/api/features` then reports `claimGameValuationV2: true`. Unset or any other value keeps the legacy estimate and score. Card cache version follows the flag so a reload rebuilds cached cards. No migration. |
| `BILLING_LINK_PAY_LIMIT` | unset (12) | unset | Pay-link tries per address per 10 minutes. |
| `STRIPE_SECRET_KEY`, `STRIPE_PUBLISHABLE_KEY` | only when connecting Stripe; sandbox (test) keys first | sandbox keys only | Stripe's secret key (`sk_…` or a restricted `rk_…`) and publishable key (`pk_…`), both from the same mode. Whether Stayblz takes real money comes from the secret key itself (`sk_live_…`). Server only, never `VITE_*`. The publishable key reaches browsers through the API (`GET /api/pay/processor`). |
| `STRIPE_WEBHOOK_SECRET` | with Stripe | the secret `stripe listen` prints | Signing secret (`whsec_…`) of the Stripe webhook for Stayblz's own account: `https://<api>/api/billing/webhook/stripe`. |
| `STRIPE_CONNECT_WEBHOOK_SECRET` | with Stripe | unset (`stripe listen` signs both with one secret) | Signing secret of the second Stripe webhook, for events on stables' accounts ("Connected accounts": `account.updated`, payouts). Same address. Without it, stables' status and payout results only update when the owner presses refresh. |
| `EMAIL_PROVIDER`, `RESEND_API_KEY`, `EMAIL_FROM` | set when invoice and invite email should send | unset | Resend transactional email. `GET /api/status` → `delivery.email` reports whether each setting is present, as booleans only. |
| `SMS_PROVIDER`, `TELNYX_API_KEY`, `TELNYX_PUBLIC_KEY`, `TELNYX_MESSAGING_PROFILE_ID`, `TELNYX_FROM_NUMBER` | set when texting should send | unset | Telnyx. `GET /api/status` → `delivery.sms` reports whether each setting is present, as booleans only. `FEATURE_SMS` still has to be exactly `on` before barn texts send. |
| `FEATURE_SMS` | unset (off) until Telnyx is set up | unset | Barn texting (`routes/smsBilling.ts`, `lib/sms.ts`). On only when exactly `on`. Needs `TELNYX_API_KEY`, `TELNYX_PUBLIC_KEY` (the webhook signing key, base64) and `TELNYX_MESSAGING_PROFILE_ID`. Telnyx's messaging webhook must point at `https://api.stayblz-app.com/api/sms/webhook` (unsigned calls get 401). A barn's sending number is set by Stayblz staff only (admin/superadmin who owns the barn, or `PUT /api/admin/sms/stables/:stableId`): since 2026-12-18 regular owners get 403 `staff_assigns_numbers`, because a self-assigned number would text on Stayblz's Telnyx bill. Turning it on without SSH: put the keys in the repo's Actions secrets (`TELNYX_API_KEY`, `TELNYX_PUBLIC_KEY`), then run Actions → "Turn on texting and Stayblz AI" (`.github/workflows/sms-ai-on.yml`). |
| `SMS_PRICE_CENTS_PER_SEGMENT` | unset (5) | unset | Stayblz's price per text segment, in cents. |
| `FEATURE_SMS_SELF_SERVE_NUMBERS` | unset (off) | unset | Barn owners turn the Texting add-on on or off. On only when this and `FEATURE_SMS` are both exactly `on`. `/api/features` then reports `smsSelfServeNumbers: true`. While it is off, `POST`/`DELETE /api/workspace/billing/sms/number` and `GET /sms/number/status` answer 404, invoice text stays the earlier wording, and staff still assign dedicated numbers. Texts go out from the Stayblz pool in `SMS_POOL_NUMBERS` or `TELNYX_FROM_NUMBER`. Monthly fee is `SMS_NUMBER_MONTHLY_CENTS` (default 500). Turn it on or off by hand with Actions → "Turn on SMS self-serve numbers" / "Turn off SMS self-serve numbers". Neither workflow runs on push. Migration `202701070002_sms_self_serve_numbers.sql` is not applied by deploy. |
| `SMS_NUMBER_MONTHLY_CENTS` | unset (500) | unset | Monthly Stayblz fee for the barn Texting add-on, in cents. Recorded in `sms_number_monthly_charges`. This change does not charge a card. |
| `SMS_POOL_NUMBERS` | unset | unset | Comma-separated Stayblz Telnyx pool numbers. Seeded into `sms_pool_numbers` with `TELNYX_FROM_NUMBER` when present. |
| `SMS_POOL_AUTO_PROVISION` | unset (off) | unset | Never buys a Telnyx number unless this is exactly `on`. Default off. This change does not purchase numbers. |
| `XAI_API_KEY` (or `STAYBLZ_AI_API_KEY`, `OPENAI_API_KEY`) | unset until the boss's key is added | unset | Stayblz AI (`lib/stayblzAiEngine.ts`). `STAYBLZ_AI_API_KEY` wins, then xAI (Grok, `grok-3-mini` unless `STAYBLZ_AI_MODEL`), then OpenAI. Stayblz AI chat uses that same default until `STAYBLZ_AI_PROVIDER=gemini` (or a `gemini-` model / Gemini base URL) and `GEMINI_API_KEY` are set. No key = `/api/ai/*` answers 503 "isn't ready yet". Prices: `STAYBLZ_AI_PRICE_CENTS` (1900), `STAYBLZ_AI_INCLUDED_CREDITS` (100), `STAYBLZ_AI_OVERAGE_CENTS` (25); `STAYBLZ_AI_COMPLIMENTARY_EMAILS` = free list (admins already free). Members' questions are sent to that AI company. Same workflow as texting: Actions secret `XAI_API_KEY` (optional `STAYBLZ_AI_COMPLIMENTARY_EMAILS`) → run "Turn on texting and Stayblz AI". Horse public-info search uses this key only when Gemini is unset or returns nothing. `grok-3` models are not used for that live `web_search` call; the fallback model is `STAYBLZ_AI_WEB_SEARCH_MODEL` or `grok-4-fast-non-reasoning`. |
| `STAYBLZ_AI_PROVIDER` | unset (chat stays on xAI/OpenAI) | unset | Stayblz AI chat provider. Exactly `gemini` sends `/api/ai/assistant/chat` and `/chat/stream` to Google Gemini (`lib/stayblzAiGeminiChat.ts`) when `GEMINI_API_KEY` is set. Blank, `xai`, `openai`, or `stayblz` keeps the current chat path. A Gemini key used for horse search does not switch chat by itself. |
| `GEMINI_API_KEY` | unset until the key is added | unset | Open-web horse enrichment (`lib/horseWebEnrich.ts`) and, after the chat switch above, Stayblz AI chat. When set, Fill from public info and Add Horse lookup ask Gemini (`GEMINI_HORSE_SEARCH_MODEL`, else `GEMINI_MODEL`, else `gemini-3.8-flash`) to search the public web with Google Search grounding. The key is sent as the `x-goog-api-key` header, never in the URL. A 404 on that default, with neither model variable set, tries `gemini-3.5-flash-lite` once. No key, a failed search, or an empty answer falls back to xAI live web search. A live call is Stayblz's price in `HORSE_WEB_LOOKUP_PRICE_CENTS`. It does not meter a Stayblz AI run. Put the key in Actions secret `GEMINI_API_KEY`, then run "Turn on Google Gemini horse search" (`.github/workflows/gemini-key-on.yml`). |
| `GEMINI_MODEL` | unset (`gemini-3.8-flash`) | unset | Default Gemini model for horse search when `GEMINI_HORSE_SEARCH_MODEL` is unset. `gemini-3.8-flash` is the default. A 404 on the default tries `gemini-3.5-flash-lite` once. An explicit `GEMINI_MODEL` or `GEMINI_HORSE_SEARCH_MODEL` is not replaced. |
| `HIP_ANALYSIS_GEMINI` | unset (off) | unset | Analyze Hip with AI uses Gemini Google Search grounding only when this is exactly `on`. Same key and model as horse search. A missing key, a failed search, or invalid JSON falls back to the stored-fact analysis with no Gemini error text. Results cache in `hip_ai_analysis` for 7 days. A cache hit is read before catalog ground is loaded. Concurrent taps for the same hip share one Gemini run. Live calls are capped per user per hour (`HIP_ANALYSIS_GEMINI_USER_HOURLY_CAP`, default 12) and by a daily spend cap (`HIP_ANALYSIS_GEMINI_DAILY_USD_CAP`, default 3). When the daily cap is hit, the reply keeps the catalog sections and says to try later. `/api/features` reports `hipAnalysisGemini`. Migration `migrations/202612290003_hip_ai_analysis.sql` is not applied by deploy. |
| `HIP_ANALYSIS_PREWARM` | unset (off) | unset | Keeneland January boot-time cache warm runs only when this is exactly `on`. The warm still stops at the first 100 hips. |
| `HORSE_WEB_LOOKUP_PRICE_CENTS` | unset (`10`) | unset | Stayblz price for one live web horse lookup, in cents. Default `$0.10`. A Stayblz database match and a 24-hour cache hit are not billed. A regular member needs a card or US bank account and a `paid_feature_consents` row for `horse_web_lookup` before the live call. Admins and `STAYBLZ_AI_COMPLIMENTARY_EMAILS` are not billed. Each live call is recorded in `horse_web_lookup_charges`. Migration `migrations/202612280013_horse_web_lookup.sql` is not applied by deploy. |
| `JAMESON_CAPTURE_STAFF` | unset (on) | unset | Unset means Jameson captures admin and staff messages in a Jameson-enabled chat, so an admin can try the flow. Set to off, false, 0, or no to skip those messages. Jameson's own posts are never captured. |
| `JAMESON_BACKFILL` | unset (on) | unset | Unset means the API backfills the listed earlier feedback messages on start, posts one Jameson reply for each saying the request is being built, and sets status to in progress. A re-run does not insert or post again. Set to off, false, 0, or no to skip the backfill. |
| `JAMESON_AUTO_ACK` | unset (on) | unset | Unset means Jameson posts one short acknowledgment in the original chat when a new feedback row is captured. Set to off, false, 0, or no to leave acknowledgments to the admin page. At most one ack per message. Jameson's own posts are never acknowledged. |
| `JAMESON_WEBHOOK_URL`, `JAMESON_WEBHOOK_SECRET` | unset until both are set | unset | When a `jameson_feedback` row is created, the API POSTs `jameson.feedback.created` to this URL with `Authorization: Bearer` and the secret. If either name is unset, nothing is sent. The chat send does not wait on the webhook. Put both values in the GitHub repository secrets `JAMESON_WEBHOOK_URL` and `JAMESON_WEBHOOK_SECRET`, then run Actions → "Update server env" (`.github/workflows/update-server-env.yml`). A blank secret leaves that name untouched. The workflow writes the server `.env`, runs `pm2 reload ecosystem.config.cjs --update-env && pm2 save`, and prints only whether each Jameson secret is set. Never print or commit the secret. |
| `YOUTUBE_API_KEY` | unset until the key is added | unset | YouTube Data API v3 key for Stayblz TV live status, workout playlist sync, and the official race-replay backfill. Unset skips those YouTube Data API calls. Never print or commit the key. Set it with an encrypted env request (see "Encrypted env requests") or by putting the value in the GitHub repository secret `YOUTUBE_API_KEY` and running Actions → "Update server env". A blank secret leaves the existing server value untouched. |
| `FEATURE_HORSE_PUBLIC_LOOKUP_V2` | unset (on) | unset | Hardened public lookup and whole-page fill. On unless exactly `off`. `/api/features` reports `horsePublicLookupV2`. Caps: `HORSE_PUBLIC_LOOKUP_USER_DAILY_CAP` 25, `HORSE_PUBLIC_LOOKUP_GLOBAL_DAILY_CAP` 500, `HORSE_PUBLIC_LOOKUP_BACKFILL_DAILY_CAP` 200, `HORSE_PUBLIC_LOOKUP_DAILY_USD_CAP` 25. Provider calls stay at `HORSE_PUBLIC_LOOKUP_CONCURRENCY` 2 with `HORSE_PUBLIC_LOOKUP_GAP_MS` 400. A Gemini 429 backs off with jitter, then falls back to xAI web search. A Gemini 402 or quota 403 opens a 1-hour cool-off and later lookups go straight to xAI. Each provider call times out at `HORSE_PUBLIC_LOOKUP_TIMEOUT_MS` (default 90000) after it starts, and a Gemini timeout or empty grounded reply falls through to xAI. Grounded Gemini search does not send thinkingConfig. Migrations `202701070003` through `202701070007` are not applied by deploy. |
| `FEATURE_HORSE_CAREER_SUMMARY` | unset (on) | unset | Horse-page career summary, seasons, and stakes. On unless exactly `off`. Unknown stays null. `/api/features` reports `horseCareerSummary`. |
| `FEATURE_HORSE_AI_FILL` | unset (off) | unset | Add Horse AI Fill (`POST /api/horses/ai-fill`) stays hidden unless this is exactly `on`. `/api/features` then reports `horseAiFill: true`. The lookup reuses the `$0.10` `horse_web_lookup` card and consent. A charge is recorded only when at least one extra verified field is returned. A close sire spelling is kept and the published sire is returned. A sire mismatch or empty first pass retries once by horse name. The Gemini call, including that retry, stops at `HORSE_AI_FILL_GEMINI_TIMEOUT_MS` (default 40 seconds). Daily caps default to `HORSE_AI_FILL_USER_DAILY_CAP` 10 and `HORSE_AI_FILL_GEMINI_DAILY_CAP` 200. No migration. |
| `FEATURE_COMMUNITY_HORSE_PROFILE_1223` | unset (off) | unset | Signed-in community horse profile. On only when exactly `on`. Missing, empty, `ON`, or `true` leaves it off. `/api/features` then reports `communityHorseProfile1223` as `"on"` or `"off"`. The website turns the profile on only for the exact string `"on"`. Turn it on or off by hand with Actions → "Toggle community horse profile" (`.github/workflows/toggle-community-horse-profile.yml`). Default `state` is `off`. The workflow does not run on push. |
| `FEATURE_QUICKBOOKS_IMPORT` | unset (off) | unset | QuickBooks import. On only when exactly `on`. `/api/features` then reports `quickbooksImport: true`. Needs `QUICKBOOKS_CLIENT_ID`, `QUICKBOOKS_CLIENT_SECRET`, `QUICKBOOKS_TOKEN_ENC_KEY`, and optional `QUICKBOOKS_REDIRECT_URI`. Guide: `docs/quickbooks-import.md`. Migration `202612290024_quickbooks_import.sql` is not applied by deploy. |
| `FEATURE_BARN_ASSISTANT` | unset (off) | unset | Anna, the Barn Office assistant. On only when exactly `on`. `/api/features` then reports `barnAssistant: true`. Prices: `BARN_ASSISTANT_PRICE_CENTS_MONTHLY` (4900), `BARN_ASSISTANT_PRICE_CENTS_YEARLY` (49000), `BARN_ASSISTANT_FOUNDING_PRICE_CENTS_MONTHLY` (2900), `BARN_ASSISTANT_FOUNDING_MONTHS` (3), `BARN_ASSISTANT_PLUS_PRICE_CENTS_MONTHLY` (7900). Caps: `BARN_ASSISTANT_HOURLY_CAP` (40), `BARN_ASSISTANT_DAILY_CAP` (200). Uses the Stayblz AI key. Migration `202612290021_barn_assistant.sql` is not applied by deploy. Guide: `docs/barn-assistant.md`. |
| `FEATURE_ANNA_PRICING` | unset (off) | unset | Anna pricing and the barn approval gate. On only when exactly `on`. `/api/features` then reports `annaPricing: true`. While off, `barnAssistantOffer()` returns `approved: false` and `pricingHeld: true`, barn_assistant approvals are refused, and Anna writes plus confirm cards skip the 402 gate. No migration. |
| `PORT`, `RENDER`, `RENDER_GIT_COMMIT` | set by Render | — | |

Render service settings: Node 22.12 or newer; build `npm ci --include=dev && npm run build` (TypeScript is a
dev dependency, and npm skips those when `NODE_ENV=production`); start `npm start`; health check path `/api/health`.

## API server (AWS EC2, nginx in front)

- **Upload size: nginx needs `client_max_body_size 110m;`.** nginx's default is 1 MB, which refused every chat file,
  Marketplace video and stallion video over 1 MB after the move to EC2 on 2026-12-02 (nginx answers 413; through
  Vercel the browser sees a 502). `deploy.yml` writes `/etc/nginx/conf.d/stayblz-uploads.conf` with that line and
  reloads nginx when the deploy user has passwordless `sudo`; otherwise it prints a warning and the line must be added
  by hand (in the `server` block for `api.stayblz-app.com` or that conf.d file), then `sudo nginx -t && sudo systemctl reload nginx`.
  Check (the deploy does it): a 2 MB POST to `https://api.stayblz-app.com/api/health` must answer anything but 413.
- pm2 runs one process (`ecosystem.config.cjs`); scheduled jobs live inside it.
- **Changing a setting:** edit `~/stayblz-backend/.env`, then `pm2 reload ecosystem.config.cjs --update-env && pm2 save`.
  pm2 can hold an old copy of a setting, and that copy wins over `.env`. The API's start-up log then says
  `[env] … has a different value for NAME`. If it does, start it once with a clean environment (a few seconds offline):
  `env -u NAME pm2 delete stayblz-api; env -u NAME pm2 start ecosystem.config.cjs && pm2 save`.
  Actions → "Update server env" (`.github/workflows/update-server-env.yml`) does that write and reload by hand.
  It reads `STRIPE_SECRET_KEY`, `TELNYX_API_KEY`, `TELNYX_PUBLIC_KEY`, `TELNYX_FROM_NUMBER`, `RESEND_API_KEY`,
  and `YOUTUBE_API_KEY` from Actions secrets, and takes `SMS_PROVIDER`, `EMAIL_PROVIDER`, `EMAIL_FROM`, and `FEATURE_SMS` as inputs.
  Optional flags are set with one `feature_flags` input of comma- or space-separated `NAME=on` or `NAME=off` pairs:
  `FEATURE_BARN_ASSISTANT`, `FEATURE_QUICKBOOKS_IMPORT`, `FEATURE_AI_COLLECTIONS`,
  `FEATURE_BANK_LINK`, `FEATURE_GUEST_ACH`, `FEATURE_CATALOG_PAYWALL`, `FEATURE_HIP_AI_PAYWALL`, `FEATURE_PAYWALL_WINBACK`,
  `NOMINATION_CHECKS`, `NOMINATIONS_BULK_VERIFY`, `NOMINATIONS_HUB_REFRESH`, `FEATURE_NOMINATION_MAIL`,
  `FEATURE_QH_CATALOGS`, `CATALOG_RESOLVE_ONLINE`, and `FEATURE_TRACK_PHOTO_UPLOAD`.
  Example: `FEATURE_QH_CATALOGS=on,FEATURE_TRACK_PHOTO_UPLOAD=on`.
  A blank secret or input leaves that name untouched. A blank `feature_flags` leaves every listed flag untouched.
  `FEATURE_SMS` turns texting on only when the input is exactly `on`.
  Each `feature_flags` value accepts only `on` or `off`. Unknown names are refused.
  The live API reads `~/stayblz-backend/.env` first, then `/etc/secrets/.env` if that file exists. pm2's saved environment
  still wins over both files, so the workflow exports the new values, reloads with `--update-env`, and saves pm2.
  It keeps fork mode and 1 instance. Before writing it copies each file it will change to `.env.bak-<UTC>` with mode 600
  and prints that path. Logs show only key names and `set` or `unchanged`.
  To undo, run the same workflow again and put the printed backup path in `rollback_backup`. That restores the file and reloads.

## Encrypted env requests

A push to `main` that changes `deploy/env-requests/**` runs Actions → "Server env requests"
(`.github/workflows/server-env-requests.yml`). The workflow prints the env public key between
`-----STAYBLZ-ENV-PUBKEY-----` markers. It never prints secret values. `scripts/apply-env-requests.cjs`
accepts only allowlisted names, including `YOUTUBE_API_KEY`. pm2 stays fork mode with 1 instance.

To submit an encrypted `YOUTUBE_API_KEY` request:

1. Open the latest successful "Server env requests" run and copy the public key between the
   `-----STAYBLZ-ENV-PUBKEY-----` markers into a local file such as `pubkey.pem`.
2. Write a local JSON file that is not committed, for example `youtube-api-key.json`:
   `{"YOUTUBE_API_KEY":"<paste the key here>"}`.
3. Encrypt it:
   `scripts/env-request-encrypt.sh pubkey.pem youtube-api-key.json > deploy/env-requests/006-youtube-api-key.enc.json`
4. Commit only the `.enc.json` file under `deploy/env-requests/`. Merging that file to `main` applies it.
5. Delete the local JSON and the public-key copy. Never commit the plaintext key.

The other sanctioned path is the GitHub repository secret `YOUTUBE_API_KEY`, then Actions →
"Update server env" (`.github/workflows/update-server-env.yml`). A missing or blank secret leaves
any existing server value untouched.

## Website (Vercel → Project)

- Environment variables: none needed. `VITE_API_URL` is ignored by production builds; never add secrets to `VITE_*`.
- Build: framework Vite, build `npm run build`, output `dist`, Node 22.
- Domains: `stayblz-app.com` (primary) and `www.stayblz-app.com` → redirect to `stayblz-app.com` (308).
  `vercel.json` redirects the old `stayblz-frontend.vercel.app` address to `https://stayblz-app.com`.
- **`www` certificate (checked 2026-11-19: broken).** `www.stayblz-app.com` (CNAME → Vercel) is served the
  certificate for `stayblz-app.com` only, so every browser shows "Your connection is not private" on the `www`
  address, and because the main site sends HSTS with `includeSubDomains` there is no "proceed anyway". Fix in
  Vercel → Project → Settings → Domains → `www.stayblz-app.com`: if it says Invalid Configuration, set the DNS record
  it shows at Bluehost (CNAME `www` → the value Vercel gives); then use Refresh / re-issue, or remove `www` and add it
  again as "Redirect to stayblz-app.com". Check: `openssl s_client -connect www.stayblz-app.com:443 -servername
  www.stayblz-app.com` must list `DNS:www.stayblz-app.com` in Subject Alternative Name. Keep `includeSubDomains`.

## Supabase (Authentication)

- URL Configuration → Site URL `https://stayblz-app.com`; Redirect URLs `https://stayblz-app.com/auth/confirm`,
  `https://stayblz-app.com/auth/confirm?recovery=1`, `http://localhost:5173/auth/confirm`. Remove the old
  `stayblz-frontend.vercel.app` entries.
- Providers → Email: Confirm email on; Email OTP Expiration 3600 (the emailed links last that long).
- Emails → Templates: paste from `email-templates/` (see its README). Since 2026-11-19 every email is **link-only**
  (no 6-digit codes): paste the new templates before releasing that change.
- Emails → SMTP: Resend (`smtp.resend.com`), sender `no-reply@stayblz-app.com`, name `Stayblz`.
- Rate Limits: keep the defaults or lower; the API adds its own per-address limit on emails.
- Providers → Google: leave **off**. Stayblz checks Google tokens itself (`docs/google-and-passkeys.md`). Turning this provider on as well can create accounts without the Terms check.

## Google sign-in and passkeys

Off until the flags below are exactly `on` and `migrations/202612280006_google_and_passkeys.sql` is applied by hand. The website contract is `docs/google-and-passkeys.md`. Nothing here belongs in a `VITE_` variable.

| Variable | Production | Notes |
| --- | --- | --- |
| `FEATURE_GOOGLE_SIGNIN` | unset (off) | Exactly `on` after the migration and the Google client are in place. |
| `GOOGLE_OAUTH_CLIENT_ID` | the web client id | Not a secret. JavaScript origin `https://stayblz-app.com`. |
| `GOOGLE_OAUTH_CLIENT_SECRET` | the web client secret, only if the site uses the redirect code | Server only. The Google button (ID token) does not need it. |
| `FEATURE_PASSKEYS` | unset (off) | Exactly `on` after the migration. Face ID and fingerprint stay on the device. |
| `WEBAUTHN_RP_ID`, `WEBAUTHN_ORIGIN`, `WEBAUTHN_RP_NAME` | **unset** | Unset keeps the relying party at `https://stayblz-app.com` / `stayblz-app.com` / `Stayblz`. |

## Email domain (Resend + Bluehost DNS)

Records seen in public DNS on 2026-11-13: DKIM `resend._domainkey`, SPF and return-path MX on `send.`,
DMARC `p=none`. The Resend dashboard is the source of truth for "Verified". Once mail is flowing well,
move DMARC to `p=quarantine` and add a `rua=` report address. The bare domain has no MX record, so
mail sent to `@stayblz-app.com` addresses bounces; add one before using a support address.
