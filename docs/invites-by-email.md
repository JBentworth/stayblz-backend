# Invites by email and text

People who are not on Stayblz yet can be invited by email or text to co-own a horse or join a barn team. Hidden unless `FEATURE_INVITES_BY_EMAIL` is exactly `on`. Flag off keeps today's barn-invite and member co-owner routes.

Email uses the existing Resend sender (`EMAIL_PROVIDER=resend`, `RESEND_API_KEY`, `EMAIL_FROM`) and is sent automatically when an invitation is created. Texts go out from the Stayblz SMS pool only while `FEATURE_SMS` and `FEATURE_SMS_SELF_SERVE_NUMBERS` are both exactly `on`. The text starts with the barn name (or `Stayblz:` for a horse), includes the join link, consent wording, and `Reply STOP to opt out`. Tests stub Telnyx and Resend.

Migration `migrations/202701100001_invites_by_email.sql` (+ `.down.sql`) is additive and is not applied by deploy.

Turn the flag on or off by hand with Actions → "Turn on invites by email" / "Turn off invites by email". Neither workflow runs on push.

## Barn team

`POST /api/workspaces/invitations` `{ email?, role?, phone? }` — at least one of email or phone when the flag is on. Returns `{ invitation, token, delivery }`. Emails `/join?stableInvite=<token>` and texts the same link from a pool number.

`POST /api/workspaces/invitations/:id/resend` issues a new token and sends again. Managers cannot invite or resend a manager. Only the owner can invite a manager.

Accept: `POST /api/workspaces/accept-invitation` `{ token }` or `POST /api/workspaces/my-invitations/:id/accept`. The signed-in account matches the invite email, or a verified phone on the account.

`GET /api/public/horse-owner-invites/barn/:token` → barn name, inviter, `cta: "Join this barn"`.

## Horse co-owners

Existing `POST /api/community/horses/:id/owners` `{ accountId, shareBps? }` stays.

`POST /api/community/horses/:id/owners/email` `{ email?, phone?, shareBps? }` — lead owner only. Email or phone is enough.

- `201 { invited: true, delivery: { email, text } }` whether or not the contact already has an account.
- An active account takes the existing pending member-invite path.
- Otherwise a `horse_owner_invitations` row is stored and the link is `/join?horseInvite=<token>`.

`GET /api/community/horses/:id/owners` adds pending invites as `{ id, inviteId, email, name: "Invited · email", status: "pending", shareBps, kind: "email" }`.

`GET /api/public/horse-owner-invites/:token` → horse name, photo URL, inviter, `cta: "Join this horse"`.  
`GET /api/public/horse-owner-invites/:token/photo` serves the cover photo for that pending invite.

On signup or login with that verified email or phone, the invite becomes the usual pending co-owner row. Token accept while signed in also matches email or verified phone.

## Errors

| Status | Code | When |
| --- | --- | --- |
| 400 | `invalid_email` | Email malformed, or neither email nor phone |
| 400 | `invalid_phone` | Phone present but not a US number |
| 400 | `invalid_invitation` | Token bad, expired, used, or wrong email/phone |
| 403 | `lead_only` | Co-owner or stranger tries to invite |
| 403 | | Manager invites a manager |
| 404 | `route_not_found` | Flag off |
| 409 | `already_invited` | Already an owner or already invited |
| 429 | `auth_rate_limited` | More than 20 invite sends per user per 10 minutes |
| 503 | `schema_pending` | Migration not applied |
