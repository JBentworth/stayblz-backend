# Member phone and Stayblz text alerts

Written 2026-12-21. The website settings screen is a separate change. This is the API it should call.

Texting stays **off** until `FEATURE_SMS` is exactly `on`. `GET /api/features` reports `sms`. While the flag is off, the routes below answer **404**.

Migration `migrations/202701030004_member_sms_alerts.sql` is **not** applied by deploy. If the flag is on and the tables are missing, `GET /api/sms/alerts` still answers 200 with `sendingReady: false`, and save or opt-out answers **503** `sms_unavailable`. No text is sent.

Alert texts are sent by Stayblz, from the Stayblz sending number. They do not use a barn number. Staff assign that number with `PUT /api/admin/sms/stayblz` `{ "from": "<E.164 number already on the Telnyx account>" }`. This repository does not contain a sending number.

## Member settings

All three routes need a signed-in member.

### `GET /api/sms/alerts`

```json
{
  "sms": true,
  "phone": "+15055550199",
  "alertsOptedIn": true,
  "carrierOptedOut": false,
  "consentText": "I agree to receive Stayblz alert texts at this mobile number, including racing alerts. Message frequency varies. Message and data rates may apply. Reply STOP to opt out, START to opt back in.",
  "consentAcceptedAt": "2026-12-21T02:00:00.000Z",
  "sendingReady": false
}
```

`phone` is E.164 or `null`. `sendingReady` is true only when Telnyx is configured and a Stayblz sending number is assigned. Show `consentText` beside the opt-in control.

### `PUT /api/sms/alerts`

```json
{
  "phone": "5055550199",
  "alertsOptedIn": true,
  "consentAccepted": true
}
```

- `phone` may be a US 10-digit number or E.164. Omit it to keep the saved number. Send `null` or `""` to clear it, which also turns alerts off.
- Turning alerts on, changing the number while alerts stay on, or turning them back on after STOP, requires `consentAccepted: true`.
- `alertsOptedIn: false` opts out and keeps the number.

Errors: `400` `bad_phone`, `phone_required`, `consent_required`, `bad_settings`; `409` `phone_taken`; `503` `sms_unavailable`.

### `POST /api/sms/alerts/opt-out`

No body. Turns text alerts off and keeps the saved number. Same JSON as GET.

## STOP and START

A STOP reply to the Stayblz sending number sets `alertsOptedIn` false and `carrierOptedOut` true. START turns alerts back on only when that number already accepted the consent line. A STOP to a barn number still opts out of that barn only.

## What a text contains

Each alert text is sent once per saved bell alert. It includes the alert title, a short body, `Open:` plus the Stayblz URL for that alert's link (race entries open `/racing/races/:id`), and `Reply STOP to opt out.` A later tune-in alert 10 minutes before post can use the same text, with a link to that race's entries.
