# AI payment reminders

Barn Office can draft polite payment reminders for unpaid invoices. The barn reviews every message before it goes out.

## Flag

`FEATURE_AI_PAYMENT_REMINDERS` stays off unless the value is exactly `on`. `/api/features` then reports `aiPaymentReminders`. Unset, `off`, `ON`, and every other value hide the routes.

## Barn controls

Owners and managers open Barn Office → Invoices → Reminders.

- Turn suggested reminders on or off for that barn. Off is the default.
- Choose the default tone: friendly, firm, or final notice.
- Choose the schedule: 3 days before the due date, the due date, and 7, 14, or 30 days after.
- Quiet hours default to 8:00 PM–8:00 AM Mountain Time. The hourly check does not draft during quiet hours.
- Generate suggestions for clients with an open balance. A manual Suggest reminders run ignores the schedule so the barn can draft now.
- Edit the subject, body, tone, and channel (email, text, or in-app). Changing tone rewrites the draft.
- Send only after Confirm. Dismiss skips that draft.

The hourly job writes drafts only. It does not email, text, or notify the client.

## Routes

All routes need a signed-in owner or manager and `X-Stayblz-Stable`.

- `GET /api/workspace/billing/reminders`
- `PUT /api/workspace/billing/reminders/settings` `{ "enabled": true, "defaultTone": "firm", "cadenceDays": [-3, 0, 7, 14, 30], "quietStartHour": 20, "quietEndHour": 8 }`
- `POST /api/workspace/billing/reminders/generate`
- `PUT /api/workspace/billing/reminders/:id`
- `POST /api/workspace/billing/reminders/:id/dismiss`
- `POST /api/workspace/billing/reminders/:id/send` `{ "confirm": true }`

Until migrations `202701080008_ai_payment_reminders` and `202701080009_ai_payment_reminder_rules` are applied, writes answer `503` `schema_pending`.

## Setup

1. Apply the migration by hand: Actions → "Apply AI payment reminders migration".
2. Turn the flag on: Actions → "Update server env" with `FEATURE_AI_PAYMENT_REMINDERS=on`.
3. Each barn turns suggestions on from the Reminders tab.

Tests mock Resend. They never send a real email or text.
