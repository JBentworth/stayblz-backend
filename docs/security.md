# Stayblz security

Written 2026-12-02. This is the main security guide for both repos. The account model (roles, sessions,
2-step login) is in `accounts-and-security.md`; billing money rules are in `billing.md`.

**The short version:** the browser never talks to the database. Every request goes through this API, which
checks who you are and what you may touch. Automatic guards in the tests fail if a change opens something up
by accident. Some protections live outside the code, in the Supabase, AWS, Vercel and GitHub dashboards;
those are in the [owner checklist](#owner-checklist-things-only-account-owners-can-do) below.

## What we protect, and from whom

| What | Why it matters | Main protection |
| --- | --- | --- |
| Accounts (email, password, sessions) | Takeover = someone acting as a customer or admin | Supabase hashes passwords; HttpOnly cookies; rate limits per address **and per account**; optional 2-step login |
| Private data (chats, notes, stables, horses, billing) | Leaks = "doxxing", lost trust | RLS + no browser grants; every route checks sign-in and membership on the server |
| Money (Billing, pay links) | Fraud, double charges, card testing | Stripe hosted fields in production; card numbers never reach our server; idempotency keys; one payment in flight per invoice; pay-link limits |
| Customers from each other | Scams in chat/Marketplace | Card numbers refused in messages; blocks; requests before strangers can chat; Marketplace disclaimer |
| The servers and keys | Whoever has the keys has Stayblz | Secrets only in `.env` on the server / Vercel settings; tests scan both public repos for secrets |

## Controls in place (checked by tests where marked ✔)

**Network and browser**
- ✔ Website headers (`vercel.json`): strict CSP (scripts from our origin + one hashed inline script; the page may only
  call its own `/api`), HSTS, `nosniff`, no framing, COOP, Permissions-Policy (camera/mic/screen for Stayblz only, payment off).
  `tests/security-headers.spec.ts`.
- ✔ API headers: JSON-only CSP `default-src 'none'`, `nosniff`, `no-store`, no framing, HSTS in production.
- ✔ Writes from other websites are refused (Origin check = CSRF protection); cookies are `SameSite=Lax`, `HttpOnly`, `Secure`.
- ✔ The Shopify store (`STORE_ORIGINS` in `lib/site.ts`) may read `/api/public/stallions`, `/api/public/marketplace`,
  `/api/updates` and `/api/health` (and what's under them) from the browser: GET only, no cookies. Never add it to `FRONTEND_URL`, which opens the whole API.
- ✔ A community post is on the open web only when its author is active and the post is `public`, or `members` and marked shareable (`GET /api/public/posts/:id`). Followers-only posts, private horses, emails, and stable or farm contact stay off that response (`docs/public-posts.md`).
- ✔ No raw HTML from data anywhere in the website (no `dangerouslySetInnerHTML`, `innerHTML`, `eval`); links in messages
  are `http(s)://` only and open with `noopener`.
- ✔ The browser bundle holds no secrets (`VITE_*` names are checked) and never stores session tokens. The only
  sign-in hint in browser storage is `stayblz.session` = `"1"` or `"0"` ("was signed in last time"), which lets the
  first screen start the sign-in check early (`public/boot.js`); it grants nothing, the cookie still decides.
- ✔ Fonts are served from Stayblz itself (`public/fonts/`, OFL): the CSP no longer allows Google's font hosts
  (`style-src 'self' 'unsafe-inline'; font-src 'self'`), and no visitor address goes to Google.
- ✔ Horse papers (`/api/horse-papers`: microchip, Coggins, health certificate, registration): only the horse's owners (lead + accepted
  co-owners) read or change them, strangers get 404 even on a public horse; files JPEG/PNG/WebP/PDF ≤10 MB checked by their bytes, served
  `private, no-store`, PDFs as downloads. `tests/horse_papers.test.cjs`.
- ✔ Request bodies are capped at 32 KB except the listed upload routes and call setup signals
  (`/api/paddock/live/send`, 256 KB: a batch of WebRTC descriptions, at most 60 signals per request and a per-person
  rate limit; call chat, reactions and every other call route keep the 32 KB cap). `tests/paddock.test.cjs`.
  Challenge e-sign (`POST /api/challenge/signatures` and `POST /api/challenge/w9`) reads up to 2 MB only after
  sign-in, so a drawn iPhone Retina signature can be stored. Other routes keep the 32 KB cap.
  `tests/challenge_esign_w9.test.cjs`.
  Until launch, Challenge HTTP routes except `POST /api/challenge/webhook` answer only for accounts in
  `RACING_CHALLENGE_ALLOWED_USER_IDS` (unset = Jason Berry). Everyone else gets 404.
  `tests/challenge_access.test.cjs`.
- ✔ Team tasks (`/api/team-tasks`): `requireBoard` on every route = admins (acting as admin) or accounts with
  `accounts.team_tasks` (set only by SQL `set_team_tasks_access`, which re-checks the caller is an active admin and logs
  `account_events`). Members get the board only, no other admin tool. Task files: signature-checked pictures/MP4/MOV/WebM/PDF,
  non-pictures sent as downloads. `tests/team_tasks.test.cjs`.
- ✔ Checked sign-ins are remembered for ≤ 30 s in memory (`lib/sessionCache.ts`, see `accounts-and-security.md` →
  "Checked sign-ins"): cleared at once by log out, account changes and admin suspension. `tests/session_cache.test.cjs`.
- `/api/status` (public) also reports the server's own speed (typical and slow answer times, error share, database
  time) for the speed check on `/status`: numbers only, never addresses, paths or people (`lib/serverLoad.ts`).
  The speed check itself only ever calls Stayblz's own addresses (`/speed/*`, `/api/health`).

**API**
- ✔ Every route needs sign-in unless it's on the reviewed public list in `tests/security.test.cjs` (`PUBLIC_ROUTES`).
  Today that's sign-in (incl. `POST /api/auth/session`, the start-up "who am I" that answers `{user: null}` instead of 401), public racing, stallion pages, Marketplace cards (nothing about the seller), Updates, pay links (token = permission), Paddock seats, health/status.
- ✔ Photos on public stallion pages and Marketplace cards are sent without GPS position or owner's name
  (`lib/photoMetadata.ts`). Videos and PDFs are sent as uploaded.
- Server-side permission checks on every private route (stable membership middleware, owner checks in SQL functions).
- ✔ Answers never include raw database/provider errors or stack traces; logs never print passwords, cookies or tokens.
- Request bodies ≤ 32 KB (admin imports read larger bodies only after the admin check; Challenge e-sign reads up to 2 MB only after sign-in); uploads checked by their real
  bytes (file signatures), not only the name or type; files are served with fixed types + `nosniff` under the API's CSP.
- Rate limits: whole API per visitor; tight limits on sign-in, sign-up, emails, 2-step codes, uploads, messages, pay links.
- ✔ **Wrong passwords are counted per account** (2026-12-02): 10 per device per 15 min, 50 per account per hour from
  anywhere. A correct password clears the device count. 2-step codes: 10 per account per 15 min, on top of the per-address limit.
- No server-side requests to addresses typed by users (no SSRF surface): outside calls go to fixed hosts only. Google sign-in calls only `https://www.googleapis.com/oauth2/v3/certs` and `https://oauth2.googleapis.com/token`. The redirect the browser sends is checked against `FRONTEND_URL` and is not fetched.
- Google sign-in and passkeys (`docs/google-and-passkeys.md`) are off unless `FEATURE_GOOGLE_SIGNIN` or `FEATURE_PASSKEYS` is exactly `on`. A Google identity is linked only when Google reports the email verified and it matches the account. An unverified Google email does not create or link. Passkeys are WebAuthn: the device checks Face ID, a fingerprint, or the screen lock, and Stayblz stores the public key only. Registering and removing a passkey requires a signed-in session. 2-step login, when it is on, still applies after either sign-in.

**Database (Supabase)**
- ✔ Every table has RLS on; `anon`/`authenticated` get **nothing** (tables, views, functions, sequences), even starting
  from Supabase's default grants. Every `security definer` function sets `search_path`. The test loads every migration.
- The server key can't change roles or account status directly (`set_platform_role` is SQL-editor only).
- `account_events`, the billing ledger and `billing_events` are append-only.

**Money**
- Production uses Stripe live. Card and bank details are collected with Stripe hosted fields (PCI SAQ-A): card numbers
  must never touch our API, logs or database. Keep idempotency keys and the one-payment-in-flight index.
  The test processor is only for local and automated tests when `BILLING_PROVIDER` is unset.
- ✔ **Ready for a real processor** (2026-12-03, `202612030001_billing_processor_ready.sql`, guide `billing-processor-handoff.md`):
  - *Interlock:* every payment says which processor and mode it used; `billing_pay_start` refuses a payment whose mode
    isn't billing's mode, a saved card from another processor/mode, and a stable whose processor account can't take payments.
  - *Test money never becomes real:* balances and payouts count only the current mode's ledger rows; going live
    (superadmin, `billing_set_mode`) ends test plans, removes test cards and asks stables to set up again; going back
    to test is refused once real money has moved.
  - *Webhooks* (`POST /api/billing/webhook/:provider`, public on purpose): signature over the raw body + timestamp
    window checked by the processor implementation; each event handled once (`billing_provider_events`, no payloads
    stored); a test-mode event is never applied on a live server.
  - *Owner change:* a trigger detaches the stable's processor account whenever its owner changes, so a new owner never
    receives payouts through the previous owner's verified account and bank.
  - *Disputes, late refund/payout failures* reach the ledger once; refunds are refused on a disputed payment.
  - The processor's ids (`account_ref`, customer refs, method refs) never reach a browser; the publishable key does,
    through the API (never a `VITE_*` variable).

**Customer protection**
- ✔ Chat, Marketplace "Message seller" and stallion requests refuse text that contains a real card number
  (Luhn-checked, 13–19 digits), with a warning that Stayblz only takes payments in Billing (`lib/sensitiveText.ts`).
- Strangers need an accepted request before chatting; blocks are respected everywhere; push endpoints must be real push services.
- ✔ Alerts only reach the people an action is about (`lib/notify.ts` → SQL `notify_people`): never the actor, never a
  suspended account, staff-only kinds only for admins, links only to paths on this site, a category set to "off" saves
  nothing (`tests/notifications_everywhere.test.cjs`). Security alerts (new-device sign-in, password and 2-step changes)
  can't be turned off. Guide: `docs/notifications.md`.

## Visitor address (rate limits behind Vercel)

Production traffic goes browser → Vercel → nginx on AWS EC2 (`api.stayblz-app.com`, since 2026-12-02) → API, so the API
sees a Vercel address that many visitors share. On EC2 set `TRUST_PROXY=1` (nginx is one hop).
`lib/clientAddress.ts` fixes this safely:

- Vercel can stamp a secret header on every `/api` request it forwards. When `x-stayblz-proxy` equals
  `STAYBLZ_PROXY_SECRET` (≥ 32 characters), the API believes Vercel's `x-real-ip` / `x-forwarded-for`. Without the secret,
  those headers are ignored (anyone could fake them by calling `api.stayblz-app.com` directly).
- `STAYBLZ_PROXY_REQUIRED=true` then refuses calls that skip the website (health/status still answer, so the deploy check works).

**Turning it on (needs a Vercel preview test first):**
1. Make a secret: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`.
2. The API server's `.env` on EC2: `STAYBLZ_PROXY_SECRET=<secret>` (leave `STAYBLZ_PROXY_REQUIRED` unset for now), then
   `pm2 reload ecosystem.config.cjs --update-env`. nginx must pass `X-Forwarded-For` on (`$proxy_add_x_forwarded_for`).
3. Vercel → Project → Settings → Environment Variables: `STAYBLZ_PROXY_SECRET=<same secret>`.
4. In `stayblz-frontend/vercel.json`, replace the `/api/:path*` **rewrite** with a **route** that sets the header
   (Vercel docs, "Restricting your origin to Vercel traffic"):
   ```json
   "routes": [
     { "src": "/api/(.*)", "dest": "https://<render-host>/api/$1",
       "transforms": [{ "type": "request.headers", "op": "set", "target": { "key": "x-stayblz-proxy" },
                        "args": "$STAYBLZ_PROXY_SECRET", "env": ["STAYBLZ_PROXY_SECRET"] }] }
   ]
   ```
   Check on a **preview deployment** that `routes` works next to the existing `rewrites`/`headers`/`redirects`
   (older Vercel versions refused the mix; if so, move all of them into `routes`). Sign in on the preview to confirm.
5. After a day of normal traffic, set `STAYBLZ_PROXY_REQUIRED=true` in the EC2 `.env` and reload.

## Rules for every new feature (also in the `stayblz-security` skill)

1. **Sign-in by default.** New routes go behind `requireAuth`. A public route needs a reason in `PUBLIC_ROUTES`.
2. **Check ownership on the server**, in the query or SQL function (`.eq("owner_id", me)`, membership checks), never only in the UI.
   Validate every id (`isUuid`) and every field (type, length, allowed values) before using it.
3. **New tables**: `enable row level security`, revoke everything from `anon`/`authenticated`, grant `service_role` only what's
   needed; `security definer` functions get `set search_path = ''` and re-check the caller. Add the file to `MIGRATIONS` in
   `tests/support/pgrest.cjs` so the guards cover it.
4. **Never send raw errors** to the browser; never log passwords, tokens, cookies or card data.
5. **Never put user text into `.or()`/filter strings** in Supabase queries; use `.eq()`/`.in()` or a SQL function.
6. **Uploads**: allow-list types, check the file's bytes, cap the size, store under a server-made path, serve with a fixed type.
7. **Limits** on anything that sends, uploads, costs money or can be guessed (codes, tokens, links): `authLimit` per person,
   `failureGuard` for wrong guesses.
8. **Money**: amounts are cents and computed on the server; every charge has an idempotency key; card numbers never reach our code.
9. **Text people send each other** (new message, comment or request features): run `hasCardNumber()` like chat does.
10. **Website**: no raw HTML; links from data must be `http(s)://` and open with `rel="noopener noreferrer"`; no secrets in `VITE_*`.
11. **Secrets** live in the server's `.env` and Vercel/GitHub settings only. Both GitHub repos are public: anything committed is public forever.
12. Run `npm test` (backend) and `npx playwright test tests/security-headers.spec.ts` (frontend). GitHub Actions run them on every push.

## Owner checklist (things only account owners can do)

Ordered by impact. None of these can be done from code.

1. **2-step login on every owner account**: GitHub, Vercel, AWS, Render, Supabase, Cloudflare, the domain registrar and the
   email inboxes behind them. Whoever gets into one of these gets Stayblz.
2. **Public repos.** Both GitHub repos are public (since 2026-11-27, so Vercel deploys the co-dev's commits). No secrets were
   found, but code, docs and notes are readable by anyone. Making them private needs the co-dev handled another way
   (e.g. a Vercel seat for them, or deploying from the owner account). Decision for the user/boss.
3. **Delete the old Render services** (`stayblz-backend-gope` and `stayblz-backend-461a`): since the move to AWS they
   still hold every secret, `gope` still answers with older code, and if either wakes up its scheduled jobs (billing
   renewals, racing pulls, scheduled chat notes) run against the live database alongside AWS's.
4. **Web Push keys on EC2** (`PUSH_VAPID_PUBLIC_KEY`, `PUSH_VAPID_PRIVATE_KEY`, `PUSH_CONTACT`): missing since the host
   move on 2026-11-27, so no phone/computer notification has been sent since. Copy the same pair from the local `.env`
   (steps in `docs/notifications.md`); `/api/status` then says `"pushAlerts": "on"`.
5. **Turn on `REQUIRE_STAFF_MFA=true`** in the EC2 `.env` once the admins have set up 2-step login (Profile → Security).
   Admins can see accounts and billing totals; a stolen admin password shouldn't be enough.
6. **Supabase → Auth**: leaked-password protection on (if the plan has it), minimum password length 12, CAPTCHA
   (Cloudflare Turnstile) when the sign-up page supports it, rate limits at defaults or lower.
7. **GitHub → Settings → Code security**: turn on secret scanning + push protection and Dependabot alerts (free for public repos).
   The workflows in `.github/` run the tests on every push once committed.
8. **Rotate keys** if one was ever pasted in a chat, email, screenshot or ticket: Supabase secret key, R2 keys, The Racing API,
   FormFav, GIPHY, Anthropic, Web Push keys (rotating push keys means every device re-subscribes).
9. **Backups**: Supabase free tier keeps little history; export the database before big releases.

## If something goes wrong

1. Contain: suspend the account (Administration → Accounts), or set `STATUS_NOTICE` and pause the feature.
2. Rotate any key that might be exposed (list above), then `pm2 reload ecosystem.config.cjs --update-env` on EC2 so the new key is used.
3. Look: `account_events` (sign-ins, 2-step, role/status changes), `billing_events`, `pm2 logs stayblz-api` on EC2.
4. Tell affected customers plainly what happened and what to do (change password, check cards).
5. Fix the cause, add a test that would have caught it, and write it down in `PROJECT_NOTES.md`.

## Known limits (honest list)

- Rate limits live in memory: they reset on restart and aren't shared between server copies.
- Until the proxy secret is set up, per-address limits are shared by visitors behind the same Vercel address
  (per-account limits don't have this problem).
- No CAPTCHA yet; no session list ("signed in on these devices") yet; no automatic alert to staff on suspicious sign-ins.
- No virus scanning of uploaded files (type, size and byte checks only). PDFs and Office files in chat download, they don't open inline.
- One EC2 server with one process (`instances: 1`, scheduled jobs run inside it): a restart briefly drops requests.
- A role or status changed straight in the SQL editor takes up to `AUTH_CACHE_SECONDS` (30 s) to apply to a session
  that is already in use. Set `AUTH_CACHE_SECONDS=0` for a moment, or restart the API, when it must apply at once.
- The API server (AWS us-west-2, Oregon) and the database (Supabase, Paris) are far apart: every database question
  crosses an ocean (~0.2 s). Moving one beside the other is the remaining big speed step (owner decision).
- **Deploys:** `.github/workflows/deploy.yml` runs the API tests and security guards first; only then does it deploy to EC2.
