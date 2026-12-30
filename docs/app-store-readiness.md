# App Store readiness API

Flags stay off unless the env value is exactly `on`. Deploy does not apply `migrations/202701080001_app_store_readiness.sql`.

## Reports

`FEATURE_REPORTS=on`

- `POST /api/reports` `{ targetType: post|profile|message|listing|user, targetId, reason: spam|harassment|scam|inappropriate|other, note? }`
- `GET /api/admin/reports`
- `POST /api/admin/reports/:id/resolve` `{ action: dismiss|hide, resolution? }`
- Chat blocking stays on `/api/messages/people/blocks`.

## Sign in with Apple

`FEATURE_APPLE_SIGNIN=on` and `APPLE_SIGNIN_CLIENT_IDS` (bundle id, plus the Services ID for the website).

- `GET /api/auth/apple/config`
- `POST /api/auth/apple` `{ idToken, remember?, nonce?, email?, firstName?, lastName?, acceptTerms?, ageConfirmed?, termsVersion? }`

The server checks the identity token against Apple's JWKS.

## Apple in-app purchases

`FEATURE_APPLE_IAP=on`. Stripe stays on the website.

- `GET /api/iap/products`
- `POST /api/iap/transactions` `{ signedTransaction, targetId? }`
- `POST /api/iap/restore` `{ signedTransactions: string[] }`
- `GET /api/iap/entitlements`
- `POST /api/iap/notifications` App Store Server Notifications V2 `{ signedPayload }`

Product ids are listed in `src/lib/appleIapCatalog.ts`.
