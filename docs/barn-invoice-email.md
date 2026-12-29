# Barn Office invoice email

Owners and managers send these from `/api/workspace/billing`. Send `Authorization` and `X-Stayblz-Stable`. SMS is not required.

Draft Send (`POST /invoices/:id/send` on a draft) still issues the invoice and emails it, as before. The routes below cover open invoices, reminders, receipts, and a manual collections email.

Every new send needs `{ "confirm": true }`. A send is scoped to the barn in `X-Stayblz-Stable`. A second identical send within two minutes answers `409 already_sent`. History is stored on `billing_events` (invoice email, reminder, receipt) or `billing_collection_events` (collections). Success is returned only when the mailer accepted the message.

`GET /invoices/:id` includes `invoice.emailActions`:

```json
{
  "sendDraft": false,
  "emailInvoice": true,
  "sendReminder": true,
  "resendReceipt": false,
  "emailOnFile": true
}
```

Show each button only when its flag is true.

## Email an open invoice

`POST /api/workspace/billing/invoices/:id/email`

Also accepted: `POST /api/workspace/billing/invoices/:id/send` when the invoice is already `open`.

Request:

```json
{ "confirm": true }
```

Success `200`:

```json
{
  "invoice": { "id": "...", "number": "QB-100", "status": "open", "payToken": "<64 hex>", "emailActions": {} },
  "delivered": true,
  "deliveryNote": "Invoice emailed to the client.",
  "emailActions": { "sendDraft": false, "emailInvoice": true, "sendReminder": true, "resendReceipt": false, "emailOnFile": true }
}
```

The invoice number and status stay the same. An imported invoice with no pay link gets one.

## Payment reminder

`POST /api/workspace/billing/invoices/:id/remind`

Request: `{ "confirm": true }`

Success `200`: same shape as email, with `deliveryNote` `Payment reminder emailed to the client.` The message includes the pay link.

## Resend a receipt

`POST /api/workspace/billing/invoices/:id/receipt`

Request: `{ "confirm": true }`

Success `200`: same shape, `deliveryNote` `Receipt emailed to the client.` Only a `paid` invoice.

## Manual collections email

`POST /api/workspace/billing/collections/send`

Hidden unless `FEATURE_AI_COLLECTIONS` is exactly `on`.

Request:

```json
{ "clientId": "...", "body": "Please pay A-1.", "channel": "email", "confirm": true }
```

`channel` defaults to email. `sms` still texts when texting is available.

Success `200`:

```json
{ "sent": true, "delivered": true, "channel": "email", "deliveryNote": "Reminder emailed to the client.", "sms": false }
```

If nothing was sent, the response is an error. `sent` is never `true` in that case.

Autopilot still records chase events and does not start emailing clients. Barns that already turned autopilot on keep that behavior.

## Error codes

| HTTP | code | When |
| --- | --- | --- |
| 400 | `confirm_required` | `confirm` is not `true` |
| 400 | `body_required` | Collections send with no client or body |
| 403 | `billing_staff_only` | Not an owner or manager of this barn |
| 404 | `invoice_not_found` | Invoice is missing or belongs to another barn |
| 404 | `not_found` | Collections client is not in this barn |
| 404 | `route_not_found` | Collections flag is off |
| 409 | `invoice_not_open` | Reminder or invoice email on a bill that is not open with a balance |
| 409 | `invoice_not_paid` | Receipt resend on an unpaid invoice |
| 409 | `invoice_not_draft` | Draft Send on an invoice that is not a draft and not open |
| 409 | `client_email_missing` | No usable client email |
| 409 | `already_sent` | Same email was delivered in the last two minutes |
| 409 | `send_in_progress` | The same send is already running |
| 409 | `invoice_not_payable` | Could not create a pay link |
| 502 | `email_failed` | The mailer refused or failed |
| 503 | `email_unavailable` | Email is not configured |
