# Barn Office invoice pay-once and multi-recipient send

Owners and managers send from `/api/workspace/billing`. Send `Authorization` and `X-Stayblz-Stable`. Each barn sees only its own invoices.

The frontend should show multi-recipient send only when the backend says so:

- `GET /api/workspace/billing/setup` includes `invoiceMultiRecipientSend: true`
- `GET /api/workspace/billing/invoices/:id` includes `invoice.emailActions.multiRecipientSend: true`

Until those flags are present, keep the current single-recipient screens.

Migration `migrations/202701070001_invoice_pay_once.sql` is additive and is not applied by deploy. Apply it by hand with Actions → "Apply invoice pay-once migration" (`direction`: `apply` or `rollback`). Until it is applied, payments still start, and the API still answers `invoice_already_paid` when a paid bill is paid again.

## Pay an invoice once

Public pay link, signed-in Billing pay, staff "Charge a card", and recorded cash or cheque payments all go through the same start lock.

| HTTP | code | When |
| --- | --- | --- |
| 409 | `invoice_already_paid` | The invoice is already paid |
| 409 | `payment_in_progress` | Someone else is paying this invoice right now, including a card waiting on 3-D Secure or a bank payment that is still processing |
| 409 | `invoice_not_payable` | The invoice was cancelled or cannot be paid |
| 409 | `invoice_changed` | The unpaid balance moved after the pay page loaded |

Example, already paid:

```json
{ "error": "This invoice is already paid.", "code": "invoice_already_paid" }
```

Example, someone else is paying:

```json
{ "error": "Someone else is paying this invoice right now. Wait for that payment to finish.", "code": "payment_in_progress" }
```

Partial recorded payments still work. The collected invoice amount cannot go above the balance. An abandoned 3-D Secure or guest bank attempt is called off after 30 minutes, and the invoice can be paid again. Stayblz does not send an automatic refund if a late processor success still lands after the invoice was paid; that payment is recorded, the invoice collected amount stays at the balance, and `payment.overpay` is written on the invoice events.

## Read send options

`GET /api/workspace/billing/invoices/:id`

```json
{
  "invoice": {
    "id": "...",
    "status": "open",
    "emailActions": {
      "sendDraft": false,
      "emailInvoice": true,
      "sendReminder": true,
      "resendReceipt": false,
      "emailOnFile": true,
      "recipient": "co.owner@example.test",
      "multiRecipientSend": true,
      "maxRecipients": 5,
      "extraSms": false,
      "extraSmsReason": "Extra invoice texts are not available. Texting still goes only to the client's saved phone, and only when that number has not opted out.",
      "extraRecipients": ["bookkeeper@example.test"],
      "prefilledEmail": "co.owner@example.test",
      "prefilledPhone": "3035550100"
    },
    "mailActivity": [
      {
        "event": "invoice.emailed",
        "at": "2026-12-30T00:00:00.000Z",
        "recipients": [
          { "email": "co.owner@example.test", "delivered": true, "deliveryNote": "Invoice emailed to the client." },
          { "email": "bookkeeper@example.test", "delivered": true, "deliveryNote": "Invoice emailed to the client." }
        ],
        "delivered": true
      }
    ]
  }
}
```

`prefilledEmail` and `prefilledPhone` are the client's saved contacts. `extraRecipients` are the extra emails remembered from the last invoice email or manual reminder. Automatic reminders and autopilot do not add those extras.

## Email an open invoice to several people

`POST /api/workspace/billing/invoices/:id/email`

Also accepted on `POST /invoices/:id/send` when the invoice is already `open`, and on draft `POST /invoices/:id/send`.

Request:

```json
{
  "confirm": true,
  "recipients": ["co.owner@example.test", "bookkeeper@example.test"]
}
```

Draft Send still does not require `confirm`. Open invoice email and reminders still do.

Each recipient gets a separate message with the same invoice and pay link. Addresses are not copied to each other. Recipients are validated, lowercased, and deduped. The client's saved email is kept if the list omitted it. At most 5 recipients.

Success `200`:

```json
{
  "invoice": { "id": "...", "status": "open", "payToken": "<stored token>" },
  "delivered": true,
  "deliveryNote": "Invoice emailed to 2 recipients.",
  "results": [
    { "email": "co.owner@example.test", "delivered": true, "deliveryNote": "Invoice emailed to the client." },
    { "email": "bookkeeper@example.test", "delivered": true, "deliveryNote": "Invoice emailed to the client." }
  ],
  "emailActions": { "multiRecipientSend": true, "extraRecipients": ["bookkeeper@example.test"] }
}
```

A retry within two minutes skips addresses that already received that email:

```json
{
  "email": "co.owner@example.test",
  "delivered": true,
  "skipped": true,
  "deliveryNote": "This address already received this email."
}
```

A request with no `recipients` field keeps the current single-recipient behavior and response.

## Manual reminder

`POST /api/workspace/billing/invoices/:id/remind`

Same body and result shape as email. Prefill `emailActions.prefilledEmail` plus `emailActions.extraRecipients`.

## SMS

Existing `sms: true` on draft Send, and `POST /invoices/:id/sms`, still text only the client's saved phone. Extra phone numbers are refused:

```json
{
  "error": "Extra invoice texts are not available. Texting still goes only to the client's saved phone, and only when that number has not opted out.",
  "code": "sms_extra_not_allowed"
}
```

The current texting consent model covers the barn's paid texting feature, the barn number, and STOP opt-out for a number already used with that barn. It does not record consent for arbitrary extra numbers, so extras stay email-only.

## Other error codes

| HTTP | code | When |
| --- | --- | --- |
| 400 | `confirm_required` | Open invoice email or reminder without `confirm: true` |
| 400 | `invalid_recipients` | A recipient is missing or not a valid email |
| 400 | `too_many_recipients` | More than 5 recipients |
| 400 | `sms_extra_not_allowed` | Extra phone numbers were included |
| 403 | `billing_staff_only` | Not an owner or manager of this barn |
| 404 | `invoice_not_found` | Invoice is missing or belongs to another barn |
| 409 | `already_sent` | Every requested address already received this email in the last two minutes |
| 409 | `send_in_progress` | The same send is already running |
| 409 | `client_email_missing` | No usable email and no recipients |
| 409 | `invoice_not_open` | Reminder or invoice email on a bill that is not open with a balance |
