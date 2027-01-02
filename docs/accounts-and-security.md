# Accounts and security

Written 2026-11-09. **The main security guide is now `security.md`** (controls, guards, rules for new features,
owner checklist); this file keeps the account model. This is the current model; older docs that mention `app_metadata.stayblz_role`,
`SUPERADMIN_EMAIL` or the `superadmin` username are out of date.

## Account model

| Layer | What it is | Who changes it |
| --- | --- | --- |
| Sign-in identity | `auth.users` (Supabase Auth): email, password, 2-step factors | The person; Supabase |
| Account | `public.accounts`: one row per identity, created automatically (trigger + `ensure_account()` fallback) | Backend through checked functions only |
| Platform role | `accounts.platform_role`: `customer` / `admin` / `superadmin` | **SQL editor only**: `public.set_platform_role(email, role)` |
| View as | `accounts.acting_role`: staff may use the site as a lower role | The person, via Profile |
| Status | `accounts.status`: `active` / `suspended` / `closed` | Admin or superadmin via Administration (not self, not a superadmin; an admin cannot change another admin) |
| Stable role | `stable_memberships.role`: `owner` / `manager` / `member` per stable | Stable owners/managers |
| Activity | `public.account_events`: append-only log (sign-ins, 2-step, role/status/view changes) | Backend inserts; nobody can edit or delete |

The API keeps reporting the customer role as `member` (`user.role`) for older clients; `user.platformRole`
is the real role and `user.role` is the role in use after "View as".

What each role can do today:

- **Customer**: racing pages, My Racing, personal messages, create/join stables.
- **Admin**: everything a customer can, plus Administration → stable directory, Accounts (search, suspend/restore, and delete a member), and the other admin tabs.
- **Superadmin**: everything an admin can, plus Account activity. A superadmin can also suspend or delete another admin.
- No platform role opens private stable records or conversations. That needs real membership.

### Building future features on accounts

Every customer-owned table (subscriptions, carts, orders, entitlements, saved horses…) should:

1. Reference the owner as `account_id uuid not null references public.accounts(id)`. Stable-owned data uses
   `stable_id` + a membership check instead.
2. `enable row level security`, grant nothing to `anon`/`authenticated`, and grant `service_role` only what the
   backend needs (default privileges already deny browser roles; migration `202611090002` turns RLS on for new tables).
3. Do multi-step or permission-sensitive writes in a `security definer` function with `set search_path = ''`
   that re-checks the actor, and grant `execute` only to `service_role`.
4. Record money, role and access changes in `account_events` (or a similar append-only table).
5. Treat an account with `status <> 'active'` as unable to buy, post or message. The API already blocks it on every request.

## Security controls in place

**Accounts and sessions**
- Email and password sign-in. Google sign-in and device passkeys are separate and off until their flags are exactly `on` (`docs/google-and-passkeys.md`). A Google account is linked only when Google says the email is verified and it matches the Stayblz account. A passkey is a public key from the device. Stayblz does not store a face image or a face template. The shared `superadmin` username was removed (a known username helps attackers).
- Passwords: 12–128 chars with upper, lower and a number. Supabase hashes them; we never see them.
- Sessions in HttpOnly, Secure, SameSite=Lax cookies; access token ≤ 1 h, refresh token scoped to `/api/auth`.
- **Checked sign-ins** (`lib/sessionCache.ts`, 2026-12-08): a sign-in that was just checked (token with the provider +
  the account row) is remembered in the server's memory for `AUTH_CACHE_SECONDS` (default 30, max 120, `0` = off) and
  never longer than the token lasts, so a page's requests don't each wait for two trips to Supabase. It is dropped at
  once on log out (this device or everywhere), on any change under `/api/auth` (profile, password, 2-step login,
  "View as", closing the account) and when an admin suspends the account from the website. A change made straight in
  the SQL editor (`set_platform_role()`, a manual suspension) applies within the cache time, not on the next request.
  Only a hash of the token is kept; suspended or closed accounts are never remembered.
  On a cache miss, `POST /api/auth/session` starts the indexed account read beside the provider check.
  A failed account read is not treated as a missing row, so it does not start a second `ensure_account` trip.
- Logging out ends only this device's session; "Sign out of all devices" (Account → Security) ends every session.
- "Keep me signed in" off → browser-session cookies that end when the browser closes, also after renewals.
- Sign-up requires accepting the current Terms version and confirming age 18+; both are stored on the account.
- Sign-up, Google account creation, onboarding, and profile name changes require a real first and last name. Placeholder, joke, and non-person names are rejected with `INVALID_PERSON_NAME`. Stable, farm, and organisation names are not checked that way. Existing sessions keep working.
- Email confirmation and password reset are link-only (codes removed 2026-11-19; rate-limited, single use).
- "This wasn't me" in the sign-up email removes an unconfirmed sign-up (<14 days old, customer only) after
  proving control of the inbox with the email's one-time token. It never signs anyone in.
- Updates posts (`site_updates`) are written only by active admins/superadmins through `save_site_update` /
  `delete_site_update` (each write is recorded in `account_events`); readers get published posts via the API, and
  members-only posts need a signed-in account. Post text is plain text (no `<`), rendered without HTML.
- Suspension also bans the identity at Supabase, so no new session can start.
- Signed-in account deletion (`docs/account-deletion.md`, `docs/account-deletion-api.md`) stays off unless `FEATURE_ACCOUNT_DELETION` is exactly `on`. The person confirms with `DELETE` and a password or a session from the last 15 minutes. The account row is closed and anonymized; shared barns, horses in someone else's care, other people's messages, and billing records stay.
- Optional 2-step login (TOTP authenticator apps). When it's on, a password-only session can only enter the
  code or sign out. Turning it off requires a fresh code and signs out every session.
- `REQUIRE_STAFF_MFA=true` (EC2 `.env`) makes 2-step login mandatory before admins open Administration.
  It's **off** for now by the user's choice (2026-11-09).

**Database**
- RLS on every table; the browser has no table or function grants at all. Everything goes through the API.
- The server key can read accounts but cannot write `platform_role`, `status` or insert accounts directly,
  and cannot call `set_platform_role`. A leaked server key still can't mint admins in our tables.
- `account_events` rejects UPDATE, DELETE and TRUNCATE, even from the database owner.

**API**
- Per-IP rate limits: whole API 1200/min (`API_RATE_LIMIT_PER_MINUTE`), tighter on login, sign-up, email, 2-step.
- Wrong passwords are also limited per account (10 per device / 15 min, 50 per account / hour) and 2-step codes
  per account (10 / 15 min), so guesses spread over many addresses don't help (2026-12-02, `security.md`).
- Origin check on all writes (CSRF), JSON-only auth requests, 32 KB body limit, generic error messages. Challenge e-sign (`POST /api/challenge/signatures`, `POST /api/challenge/w9`) reads up to 2 MB after sign-in.
- Headers: `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, strict CSP for JSON, HSTS in production.
- Mock/demo endpoints (`/api/betting`, `/api/dashboard`, mock `/api/racing/*`) and legacy admin routes were removed.

**Website (Vercel)**
- Content-Security-Policy: scripts only from our own origin plus one hashed inline theme script; no
  framing; no plugins. `tests/security-headers.spec.ts` fails if the inline script changes without its hash.
- HSTS, `X-Frame-Options: DENY`, COOP, Permissions-Policy (camera, mic, location, payment off).

## Recommended Supabase dashboard settings (manual — not checked by us)

Do these in the Supabase dashboard. They protect accounts beyond our code:

1. **Owner account**: turn on 2-step login for your own Supabase (and GitHub, Vercel, AWS) logins. Whoever
   controls these controls Stayblz.
2. **Auth → Providers → Email**: "Confirm email" may stay on (sign-up then waits for the emailed link) or be turned off (a new confirmed account is signed in at once). Duplicate emails still get the same generic check-your-email answer.
   Set minimum password length to 12.
3. **Auth → Rate limits**: keep the defaults or lower.
4. **Auth → Attack protection**: enable CAPTCHA (hCaptcha/Turnstile) once the frontend supports it; enable
   leaked-password protection if your plan offers it.
5. **Auth → Multi-factor**: TOTP enabled (it is by default).
6. **Project settings → API keys**: if the secret key was ever pasted anywhere outside the server `.env`, rotate it.
7. **Database → Backups**: the free tier keeps limited backups. Export important data before big changes.

## Known limits (honest list)

- Rate limits live in the server's memory: they reset when the EC2 API process restarts, and they are per server instance.
- Behind the Vercel proxy, the API sees Vercel's address instead of the visitor's, so per-IP limits can be
  shared between visitors. The API side of the fix (a secret proxy header, `lib/clientAddress.ts`) is built; it switches
  on when `STAYBLZ_PROXY_SECRET` is set on EC2 and Vercel (steps in `security.md`). Per-account limits already apply.
- No CAPTCHA yet on sign-up/login.
- No "sign out other devices" button or session list yet.
- Superadmin can't be suspended from the website by design; use the SQL editor if ever needed.
- The superadmin profile (name, country, racing role) is locked in the website; the API refuses edits
  (`profile_locked`). To change it, update `public.accounts` in the SQL editor. Password and 2-step login stay changeable.
- The EC2 API stays awake. A slow first request after a pm2 reload is startup, not an attack.
