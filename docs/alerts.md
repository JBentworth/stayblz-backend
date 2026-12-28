# Engagement alerts

Stayblz pull-back alerts sit on the existing bell (`chat_alerts`) and Web Push. Migration `migrations/202612290001_alert_engagement.sql` is additive and is not applied by deploy. The matching down file is `migrations/202612290001_alert_engagement.down.sql`.

## What already existed

`notify()` and the bell, per-category settings, Web Push, racing follow alerts (entry, scratch, result, workout), likes and comments, transfer steps, care alerts, nomination reminders, and the Monday racing digest.

## Defaults

Every alert type, the in-app bell, and email default on for new and existing members. A missing preference row counts as opted in. An explicit off is kept. SMS stays off until the member opts in with a verified phone. Migration `migrations/202612290002_alerts_default_on.sql` flips the stored defaults. Every email keeps a one-click unsubscribe link and a `List-Unsubscribe` header.

## Rules

When `ALERT_RULES` is unset, quiet hours, the daily push cap, bundling, and channel fallback wrap delivery after the bell row is saved.

- Quiet hours default to 9 PM–7 AM in the user's timezone, or `America/Denver`.
- Daily push cap defaults to 5. The bell is uncapped.
- Similar follows, likes, comments, horses added, and new-member notes bundle inside `ALERT_BUNDLE_MS` (default 10 minutes).
- Existing per-category settings still decide whether a row is saved.
- Security, billing, chat, and calls keep their earlier switches. Chat replies already notify.

## Channel order

1. Web Push, if the person has an active subscription and the category allows device alerts.
2. In-app bell, always, when the category is not off.
3. Email fallback for people without push, only when `EMAIL_PROVIDER=resend`, `RESEND_API_KEY`, and `EMAIL_FROM` are set. Otherwise the adapter logs and sends nothing.
4. SMS fallback only for high-value alerts (live / entered followed horse, nomination due, someone followed your horse), and only with a verified phone and `sms_opt_in_at`. SMS sends only when `SMS_PROVIDER=telnyx` and `TELNYX_API_KEY`, `TELNYX_MESSAGING_PROFILE_ID`, and `TELNYX_FROM_NUMBER` are set.

Every email or SMS fallback includes: `Get these instantly, turn on Stayblz alerts` and `/settings/notifications?enable=push&ref=<alert>`.

Email carries a `List-Unsubscribe` header and a signed `/api/alerts/unsubscribe` link. Telnyx already posts inbound messages to `POST /api/sms/webhook`. That existing handler verifies Ed25519 signatures (`telnyx-signature-ed25519`, `telnyx-timestamp`, `TELNYX_PUBLIC_KEY`) and now also handles engagement-alert STOP, HELP, START, and delivery status. `POST /api/alerts/sms/inbound` is the same handler. Telnyx 10DLC opt-out is mirrored into `sms_opt_out_at`. `TELNYX_MESSAGING_PROFILE_ID` is read from the environment.

## Flags (default on)

Set any of these to `off` and reload:

| Flag | Type |
| --- | --- |
| `ALERT_TV_LIVE` | Stayblz TV live / pre-post |
| `ALERT_FOLLOW_GOT` | Someone followed your horse, profile, or farm |
| `ALERT_RACING_FOLLOW` | Followed horse entered, scratched, result, workout |
| `ALERT_NEW_MEMBERS` | Daily New on Stayblz |
| `ALERT_WELCOME` | Welcome series |
| `ALERT_HORSE_ADDED` | Someone added a horse |
| `ALERT_RESULTS_READY` | Results are in at a track |
| `ALERT_NOMINATION_DUE` | Nomination 7 / 2 / day-of |
| `ALERT_WIN_BACK` | 7- and 14-day win-back |
| `ALERT_WEEK_SUMMARY` | Monday Your week on Stayblz |
| `ALERT_COMMUNITY` | Likes and comments |
| `ALERT_PUSH_NUDGE` | Turn on alerts |
| `ALERT_RULES` | Quiet hours, cap, bundling, fallback |
| `ALERT_SCHEDULER` | Time-based worker |
| `ALERT_PRE_RACE` | 10-minute personal alert for a followed or tracked horse. Default off until set to `on`. |
| `ALERT_PRE_RACE_BROADCAST` | Community discovery alert when a followed horse races in about 10 minutes. Default off until set to `on`. At most 3 per member per day. |

## Apply

Apply `migrations/202612290001_alert_engagement.sql` and then `migrations/202612290002_alerts_default_on.sql` with Actions → "Apply engagement alert database". Deploy does not apply them. Both files were applied to production on 2026-12-22.

## Metrics

`GET /api/admin/alerts/metrics?day=YYYY-MM-DD` is admin-only. It returns sent / opened per type, push opt-in rate, opt-ins by source, and email / SMS fallback counts. Clicks are recorded from `?ref=alert:<id>` via `POST /api/alerts/events` or `GET /api/alerts/open`.
