# Invites by email

People who are not on Stayblz yet can be invited by email to co-own a horse or join a barn team. Hidden unless `FEATURE_INVITES_BY_EMAIL` is exactly `on`. Flag off keeps today's barn-invite and member co-owner routes.

Email uses the existing Resend sender (`EMAIL_PROVIDER=resend`, `RESEND_API_KEY`, `EMAIL_FROM`). Tests stub Resend. Phone is stored and accepted on the API; texts return `texting_unavailable` until backend PR #503's pool sender is on main and `FEATURE_SMS_SELF_SERVE_NUMBERS` is exactly `on`.

Migration `migrations/202701080003_invites_by_email.sql` (+ `.down.sql`) is additive and is not applied by deploy.

## Barn team

`POST /api/workspaces/invitations` `{ email, role?, phone? }` still creates the invitation and returns `{ invitation, token }`. When the flag is on it also emails `/join?stableInvite=<token>` and adds `delivery: { email, text }`. The same answer is used whether or not that email already has an account.

`POST /api/workspaces/invitations/:id/resend` issues a new token, emails again, and is 404 while the flag is off.

Accept is unchanged: `POST /api/workspaces/accept-invitation` `{ token }` or `POST /api/workspaces/my-invitations/:id/accept`.

## Horse co-owners

Existing `POST /api/community/horses/:id/owners` `{ accountId, shareBps? }` stays.

`POST /api/community/horses/:id/owners/email` `{ email, phone?, shareBps? }` — lead owner only.

- `201 { invited: true, delivery: { email, text } }` whether or not the email has an account.
- If the email belongs to an active account, the existing pending member invite is created.
- Otherwise a `horse_owner_invitations` row is stored and the email links to `/join?horseInvite=<token>`.

`GET /api/community/horses/:id/owners` adds pending email invites as `{ id, inviteId, email, name: "Invited · email", status: "pending", shareBps, kind: "email" }`.

`POST /api/community/horses/:id/owner-invites/:inviteId/cancel`  
`POST /api/community/horses/:id/owner-invites/:inviteId/resend`

`GET /api/public/horse-owner-invites/:token` → `{ valid: false }` or `{ valid: true, horse, invitedBy, shareBps }`. No email.

On signup or login with that verified email, the invite becomes the usual pending co-owner row. `GET /api/community/horse-invites` then lists it, and `POST /api/community/horse-invites/:horseId/accept` finishes it.

`POST /api/community/horse-owner-invites/accept` `{ token }` while signed in with the matching email accepts at once and returns `{ horse, shareBps }`.

## Errors

| Status | Code | When |
| --- | --- | --- |
| 400 | `invalid_email` | Email missing or malformed |
| 400 | `invalid_phone` | Phone present but not a US number |
| 400 | `invalid_invitation` | Token bad, expired, used, or wrong email |
| 403 | `lead_only` | Co-owner or stranger tries to invite |
| 404 | `route_not_found` | Flag off |
| 404 | | Horse or invite not found |
| 409 | `already_invited` | Already an owner or already invited |
| 409 | `coowner_limit` | 20 co-owners |
| 429 | `auth_rate_limited` | More than 20 invite sends per user per 10 minutes |
| 503 | `schema_pending` | Migration not applied |
