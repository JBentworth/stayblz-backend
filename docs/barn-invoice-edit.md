# Barn Office invoice edit

Owners and managers can change an open, unpaid invoice after it was sent. The invoice keeps its number, status, and pay link, so the link the client already has shows the update. Editing never emails or texts the client.

Draft invoices still use the existing save path and do not need `confirm`.

Migration `migrations/202701060001_billing_invoice_edit.sql` is additive and is not applied by deploy. Apply it by hand with Actions → "Apply invoice edit migration" (`direction`: `apply` or `rollback`). Until it is applied, `GET /api/workspace/billing/invoices/:id` still answers, draft `PUT` still saves, payments still start, and an edit of a sent invoice answers `503 schema_pending`.

Auth: `Authorization` + `X-Stayblz-Stable`. Owner or manager only. Every read and write is scoped to that barn.

## Read whether an invoice can be edited

`GET /api/workspace/billing/invoices/:id`

The invoice object adds:

```json
{
  "canEdit": true,
  "editBlockedReason": null
}
```

When the invoice cannot be edited, `canEdit` is `false` and `editBlockedReason` is a plain sentence, for example:

- `This invoice is paid, so it can't be edited.`
- `This invoice has a payment, so it can't be edited.`
- `A payment for this invoice is in progress, so it can't be edited.`
- `This invoice is disputed, so it can't be edited.`
- `This invoice was cancelled, so it can't be edited.`
- `This invoice was written off, so it can't be edited.`
- `Editing a sent invoice isn't available until the database update is applied.`

Drafts return `canEdit: true`.

`GET` already returns `updatedAt` on the invoice. Each line already returns `chargeId`, `horseId`, `serviceOn`, `shareBps`, `taxable`, and `unit` (cents). Those field names are unchanged.

To keep linked charges, horses, service dates, and shares, send those line fields back on `PUT`. `PUT` lines use `unitCents`, the same as draft save. Map GET `unit` to `unitCents`.

## Edit a draft

`PUT /api/workspace/billing/invoices/:id`

Unchanged. Body is the existing draft save: `clientId`, `lines`, `memo`, `dueOn`, `taxRateBps`, `allowCard`, `allowBank`. No `confirm` is required.

## Edit a sent invoice

`PUT /api/workspace/billing/invoices/:id`

```json
{
  "confirm": true,
  "updatedAt": "2026-12-29T20:00:00.000Z",
  "lines": [
    {
      "category": "board",
      "description": "December board",
      "quantity": 1,
      "unitCents": 120000,
      "horseId": "optional-horse-uuid",
      "taxable": false
    }
  ],
  "dueOn": "2027-01-15",
  "memo": "Corrected board days"
}
```

Rules:

- `confirm` must be `true`.
- `updatedAt` must be the value from the last `GET`. A stale value is refused so two people cannot overwrite each other. `expectedUpdatedAt` is accepted as the same field.
- Editable fields: line `category` (type), `description`, `horseId`, `quantity`, `unitCents`, plus `dueOn` and `memo` (note). Existing line validation and `billing_invoice_recalc` totals/tax stay in use. The stored tax rate is unchanged.
- `clientId` may be omitted. If it is sent, it must match the invoice.
- Number, status, and `payToken` stay the same.
- Imported unpaid invoices can be edited the same way.
- Linked charges taken off the invoice go back to `unbilled` when no live invoice still bills them.
- The response is `{ "invoice": { ... } }` with the updated invoice, including `canEdit` and `editBlockedReason`.
- Success writes `invoice.edited` on `billing_events` with `beforeTotal` and `afterTotal`.

`200` example:

```json
{
  "invoice": {
    "id": "...",
    "number": "EB-0004",
    "status": "open",
    "payToken": "<same token>",
    "total": 120000,
    "dueOn": "2027-01-15",
    "memo": "Corrected board days",
    "canEdit": true,
    "editBlockedReason": null
  }
}
```

## Payment quotes after an edit

Quote responses (`POST /api/pay/:token/quote`, `POST /api/billing/invoices/:id/quote`, `POST /api/workspace/billing/invoices/:id/quote`) still return the fee fields and now also include `due` and `updatedAt`.

Unchanged invoices keep the previous payment rules: zero-fee card and bank payments do not need `acceptedTotalCents`, partial cash payments still work, and autopay does not go through this check. After the migration, if a barn invoice's unpaid balance changed after the pay route loaded it, the pay answers `409 invoice_changed`. A credit-card payment that still carries the old accepted total is refused by the existing fee check. After the migration, payment start also locks the invoice and refuses a quoted balance that no longer matches. Fee calculation is unchanged.

## Errors

| HTTP | code |
| --- | --- |
| 400 | `confirm_required`, `updated_at_required`, `invalid_lines`, `client_locked` |
| 403 | `billing_staff_only` |
| 404 | `invoice_not_found`, `not_found`, `horse_not_found` |
| 409 | `invoice_changed`, `invoice_paid`, `invoice_cancelled`, `invoice_uncollectible`, `invoice_disputed`, `invoice_not_editable`, `invoice_has_payment`, `payment_in_progress`, `negative_total`, `amount_too_small` |
| 503 | `schema_pending` |

A missing invoice in another barn is `404 invoice_not_found`.
