# Google sign-in and passkeys

Written 2026-12-18. The website sign-in screen is a separate change. This is the API it should call.

Both features are **off** until Jason turns them on. `GET /api/features` reports `googleSignIn` and `passkeys`. Missing, empty, `ON`, or `true` is off. Only the exact value `on` turns a feature on.

Email and password sign-in is unchanged: `POST /api/auth/login` with `{ username, password, remember }`.

The browser calls these routes on the website origin (`https://stayblz-app.com/api/...`), the same way it already calls login. Cookies are HttpOnly. Do not store the access token in browser JavaScript.

Migration `migrations/202612280006_google_and_passkeys.sql` is **not** applied by deploy. Apply it before turning either flag on: Actions → "Apply Google and passkeys database", or the Supabase SQL editor. That workflow applies only this file and checks the three tables. It does not run on push. If the flag is on and the tables are missing, the sign-in routes answer **503** `google_unavailable` or `passkeys_unavailable`. They do not answer 500.

Flags can be turned on by hand with Actions → "Turn on Google and Face ID sign-in". That workflow sets `FEATURE_PASSKEYS=on` and reloads the API. Google sign-in turns on only when the Google box is checked and `GOOGLE_OAUTH_CLIENT_ID` is provided or already in the server `.env`. Secrets are not printed. This page does not start either workflow.

## What Jason sets up

Stayblz does not ship a Google client id or secret. Add them on the API server only (`~/stayblz-backend/.env`), then reload:

```
cd ~/stayblz-backend
pm2 reload ecosystem.config.cjs --update-env
pm2 save
```

| Name | Required | What it is |
| --- | --- | --- |
| `FEATURE_GOOGLE_SIGNIN` | to turn Google on | Exactly `on`. Anything else hides the routes (404). |
| `GOOGLE_OAUTH_CLIENT_ID` | for Google | The web client id from Google Cloud (it ends in `.apps.googleusercontent.com`). This is not a secret. The website reads it from `GET /api/auth/google/config`. If there is also an iOS client, put the web id first, then a comma, then the other ids. An ID token is accepted for any id in the list. |
| `GOOGLE_OAUTH_CLIENT_SECRET` | only for the redirect/code flow | The web client's secret. Server only. Never put it in the website, in `VITE_*`, or in git. The Google button flow (ID token) does not use it. |
| `FEATURE_PASSKEYS` | to turn passkeys on | Exactly `on`. |
| `WEBAUTHN_RP_ID` | leave unset in production | Hostname of the relying party. Unset means `stayblz-app.com`. |
| `WEBAUTHN_ORIGIN` | leave unset in production | Page origin that may use a passkey. Unset means `https://stayblz-app.com`. A comma is allowed for more than one origin. |
| `WEBAUTHN_RP_NAME` | leave unset | The name the phone shows. Unset means `Stayblz`. |

Leave the Supabase Auth Google provider **off**. This API checks the Google token itself. Turning Google on inside Supabase as well can create accounts without the Terms check.

### Google Cloud

1. In Google Cloud Console, create an OAuth client of type **Web application**.
2. Authorized JavaScript origin: `https://stayblz-app.com`.
3. Authorized redirect URI, only if the website uses the code flow: `https://stayblz-app.com/auth/google`. The button flow does not need a redirect.
4. Copy the client id into `GOOGLE_OAUTH_CLIENT_ID`. Copy the secret into `GOOGLE_OAUTH_CLIENT_SECRET` only if you use the code flow.
5. Apply `migrations/202612280006_google_and_passkeys.sql`.
6. Set `FEATURE_GOOGLE_SIGNIN=on` and reload.
7. `GET /api/features` should say `googleSignIn: true`. `GET /api/auth/google/config` should say `enabled: true` and the client id. It never returns the secret.

### Passkeys (Face ID, fingerprint, device unlock)

No extra vendor account. The phone or computer does the biometric check. Stayblz never receives a face image, a face template, or a fingerprint. It stores the public key and a counter.

1. Apply the same migration.
2. Set `FEATURE_PASSKEYS=on` and reload. Leave `WEBAUTHN_RP_ID` and `WEBAUTHN_ORIGIN` unset on the server so the relying party stays `https://stayblz-app.com`.
3. `GET /api/features` should say `passkeys: true`.

A passkey registered for `stayblz-app.com` only works on that site. Local testing needs `WEBAUTHN_RP_ID=localhost` and `WEBAUTHN_ORIGIN=http://localhost:5173` on a local API, not on production.

To turn either feature off, set the flag to anything other than `on` (or delete the line) and reload. Saved links and passkeys stay in the database and are ignored. To drop the tables, with approval, after this API is no longer deployed: apply `migrations/202612280006_google_and_passkeys.down.sql`. That drops the three new tables only. It does not delete accounts.

## Google

`googleSignIn` on `GET /api/features` is true only when the flag is exactly `on` **and** `GOOGLE_OAUTH_CLIENT_ID` is set. The website should hide the button when it is false.

### `GET /api/auth/google/config`

No sign-in required.

- Flag off: **404** `{ "error": "Route not found.", "code": "route_not_found" }`
- Flag on, no client id: **503** `{ "code": "google_not_configured", "error": "Google sign-in is not set up yet.", "enabled": false }`
- Ready: **200** `{ "enabled": true, "clientId": "<web client id>" }`

### `POST /api/auth/google`

`Content-Type: application/json`. No sign-in required.

Send **one** of these:

ID token (Google Identity Services button). `credential` is accepted as another name for `idToken`.

```json
{ "idToken": "<Google JWT>", "nonce": "<optional>", "remember": true }
```

Authorization code (redirect flow). `redirectUri` must be an origin in `FRONTEND_URL` (production: `https://stayblz-app.com`).

```json
{
  "code": "<authorization code>",
  "redirectUri": "https://stayblz-app.com/auth/google",
  "codeVerifier": "<PKCE verifier, 43–128 chars>",
  "nonce": "<optional>",
  "remember": true
}
```

`remember` defaults to true, same as password login. `false` makes the cookies last only until the browser closes.

The server checks the ID token with Google's published keys. It checks the signature, the issuer (`accounts.google.com`), the audience (the client id), and the expiry. A nonce in the body must match the token.

**Existing account.** If this Google account was linked before, that Stayblz account is signed in. If it was not linked, and Google says the email is verified, and that email is already a Stayblz account, the Google account is linked and the person is signed in. Their password is left as it is.

**Unconfirmed email/password sign-up.** If someone started a Stayblz sign-up with that address but never opened the confirmation email, Google sign-in (verified email only) takes that account. The password from the unfinished sign-up is replaced with one nobody knows, so it cannot be used. The person can set a password later with Forgot password. They are signed in with Google.

**New account.** If no Stayblz account has that verified email, the server does **not** create one until the body also has the same agreements as `POST /api/auth/signup`:

```json
{
  "idToken": "<Google JWT>",
  "acceptTerms": true,
  "ageConfirmed": true,
  "termsVersion": "2026-12-03",
  "firstName": "Ada",
  "lastName": "Lovelace",
  "marketingOptIn": false
}
```

`acceptTerms`, `ageConfirmed`, and `termsVersion` are required. `termsVersion` must be one the API still accepts (the same list as email sign-up). `marketingOptIn` is optional and defaults to false. A name is required. If the body omits the name and Google sent one, that name is used. Country and racing role are optional, same as email sign-up. `role`, `app_metadata`, and `user_metadata` are rejected.

There is no confirmation email for a new Google account: Google already verified the address, so a successful create signs the person in. `created: true` means the website should send them to finish their profile.

**Unverified Google email.** No link and no account. The same error whether or not a Stayblz account exists.

### Responses

Success **200**. Session cookies are set, same as password login. The body is the usual `user` plus two flags:

```json
{ "user": { "id": "...", "email": "...", "role": "member" }, "created": false, "googleLinked": true }
```

`googleLinked` is true only on the request that stored the link. A later Google sign-in is `googleLinked: false`.

| Status | code | When |
| --- | --- | --- |
| 409 | `signup_required` | Verified Google email, no Stayblz account yet, and the terms, age, or name are missing. No cookie. |
| 403 | `google_email_unverified` | Google did not verify the email. |
| 403 | `account_suspended` | The Stayblz account is suspended or closed. |
| 401 | `google_token_invalid` | The token or code was rejected. |
| 400 | `google_code_incomplete` | A code was sent without a verifier and the server has no client secret. |
| 400 | | Bad JSON, both a token and a code, a redirect that is not our site, or a permission field. |
| 503 | `google_not_configured` | Flag is on but no client id. |
| 503 | `google_unavailable` | Migration is not applied, or Google or the database did not answer. |
| 404 | `route_not_found` | Flag is not exactly `on`. |
| 429 | `auth_rate_limited` | Too many tries. |

`signup_required` body:

```json
{
  "code": "signup_required",
  "error": "Confirm you are 18 or older and accept the Terms of Use and Privacy Notice to create an account.",
  "email": "ada@gmail.com",
  "emailVerified": true,
  "firstName": "Ada",
  "lastName": "Lovelace",
  "needs": ["acceptTerms", "ageConfirmed", "termsVersion"]
}
```

`needs` can also include `firstName`, `lastName`, or `profile`. Show the form and `POST` again with the same `idToken` plus the missing fields. Do not create the account in the browser.

A Google-only account has a random password the person never sees. Forgot password still works for that email.

If 2-step login is already on, `user.mfaPending` is true, the same as a password sign-in. Google does not skip the code.

## Passkeys

`passkeys` on `GET /api/features` is true only when `FEATURE_PASSKEYS` is exactly `on`.

This is WebAuthn. Use `@simplewebauthn/browser`: `startRegistration({ optionsJSON })` and `startAuthentication({ optionsJSON })`. The `optionsJSON` is the `options` field from the API. The device shows Face ID, Touch ID, a fingerprint, or the screen lock. The website does not open the camera and does not upload a picture.

The relying party is `stayblz-app.com` and the origin is `https://stayblz-app.com`. The ceremony has to run on that origin. `userVerification` is `required`, so the device must unlock. Attestation is `none`. The passkey is a platform passkey (this device), and it is discoverable, so the sign-in button does not need an email.

### `GET /api/auth/passkeys/config`

No sign-in required. Flag off: **404**. Flag on: **200**

```json
{ "enabled": true, "rpId": "stayblz-app.com", "rpName": "Stayblz", "origin": "https://stayblz-app.com" }
```

### Register (signed in)

`POST /api/auth/passkeys/register/options` with `{}`.

**200** `{ "options": { ...PublicKeyCredentialCreationOptions } }`

Then `POST /api/auth/passkeys/register/verify`:

```json
{ "credential": { "...browser result..." }, "name": "iPhone" }
```

**201** `{ "passkey": { "id", "name", "createdAt", "lastUsedAt", "deviceType", "backedUp" } }`

The id is Stayblz's id, used to delete it. The public key is not returned.

Signed out: **401**. Flag off: **404** after sign-in, **401** if signed out. 10th passkey: **409** `passkey_limit`.

### List and remove (signed in)

`GET /api/auth/passkeys` → **200** `{ "passkeys": [ { "id", "name", "createdAt", "lastUsedAt", "deviceType", "backedUp" } ] }`

`DELETE /api/auth/passkeys/:id` with `Content-Type: application/json` and body `{}`.

**200** `{ "ok": true }`. Someone else's id, or an unknown id: **404** `passkey_not_found`.

### Sign in (no session yet)

`POST /api/auth/passkeys/login/options` with `{}`.

**200** `{ "options": { "challenge", "rpId": "stayblz-app.com", "userVerification": "required", ... } }`

No credential list is sent, so the route does not reveal who has a passkey.

`POST /api/auth/passkeys/login/verify`:

```json
{ "credential": { "...browser result..." }, "remember": true }
```

**200** `{ "user": { ...same shape as password login... } }` and the same session cookies.

| Status | code | When |
| --- | --- | --- |
| 401 | `passkey_invalid` | The signature, the challenge, the user check, or the counter did not pass. A used challenge cannot be sent again. |
| 400 | `passkey_incomplete` | The browser result was missing pieces. |
| 403 | `account_suspended` | The account is suspended or closed. |
| 503 | `passkeys_unavailable` | The migration is not applied, or the database did not answer. |
| 404 | `route_not_found` | Flag is not exactly `on`. |
| 429 | `auth_rate_limited` | Too many tries. |

If 2-step login is on, `user.mfaPending` is true. A passkey does not skip it.

## Account activity

These are written to `account_events` and can notify the account owner: `auth.signed_in` (with `method` `google` or `passkey`), `auth.google_linked`, `auth.passkey_added`, `auth.passkey_removed`. The Google subject and the passkey public key are not put in the event.
