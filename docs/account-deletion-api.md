# Account deletion API

Signed-in self-service deletion for the App Store and Google Play. The website follows this contract.

The flag is `FEATURE_ACCOUNT_DELETION`. It is on only when the value is exactly `on`. Unset, empty, `ON`, `true`, or `off` leave it off. `GET /api/features` includes `accountDeletion` (`true` only when the flag is exactly `on`).

A signed-out caller gets **401** `{ "error": "Sign in to continue." }`.

While the flag is off, a signed-in caller gets **404** `{ "error": "Route not found.", "code": "route_not_found" }`.

Until migration `migrations/202701050001_account_deletion.sql` is applied, `POST /api/me/deletion` answers **503** `{ "error": "Account deletion is not available yet.", "code": "schema_pending" }`. Deploy does not apply that file. Apply it with Actions → "Apply account deletion migration". Pair: `migrations/202701050001_account_deletion.down.sql`.

Policy: `docs/account-deletion.md`.

## `GET /api/me/deletion`

Preview for the signed-in account. Does not delete anything.

**200**

```json
{
  "confirmPhrase": "DELETE",
  "reauth": { "password": true, "recentSessionMinutes": 15 },
  "subscriptions": [{ "id": "…", "planId": "…", "status": "active" }],
  "sharedStables": [{ "id": "…", "name": "Shared Barn", "successorRole": "manager" }],
  "horsesKeptForOthers": [{ "id": "…", "name": "Care Horse", "reason": "in_care" }],
  "blockers": []
}
```

`horsesKeptForOthers.reason` is `co_owner` or `in_care`. A blocker is `{ "code": "payment_in_progress", "message": "…" }`.

## `POST /api/me/deletion`

Deletes the signed-in account. Optional header `Idempotency-Key`.

```json
{ "confirm": "DELETE", "password": "the current password" }
```

`password` may be omitted only when the current access token was issued within the last 15 minutes.

**200**

```json
{
  "ok": true,
  "deleted": true,
  "alreadyDeleted": false,
  "transferredStables": [{ "stableId": "…", "name": "Shared Barn", "newOwnerId": "…" }],
  "transferredHorses": [],
  "keptHorses": [{ "horseId": "…", "name": "Care Horse" }]
}
```

The response clears the session cookies.

| Status | Code | When |
| --- | --- | --- |
| 400 | `confirm_required` | `confirm` is not exactly `DELETE` |
| 401 | `reauth_required` | No password and the session is older than 15 minutes |
| 401 | `reauth_failed` | Password is wrong |
| 403 | `not_allowed` | Superadmin self-delete, demo account, or closed/suspended account |
| 403 | `account_suspended` | Account is already closed or suspended |
| 409 | `payment_in_progress` | A payment is still pending or processing |
| 409 | `payout_in_progress` | A barn payout is still in progress |
| 409 | `deletion_blocked` | A shared barn has other members but none can take ownership |
| 429 | `auth_rate_limited` | More than 8 deletion attempts in 15 minutes |
| 503 | `schema_pending` | Close function is not on the database yet |
| 503 | `unavailable` | Temporary failure |

The route never accepts another account id. CSRF origin checks and the signed-in session still apply.
