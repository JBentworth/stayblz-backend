# Barn Office payouts

Manual payouts stay. The owner still taps Pay out. Stayblz does not switch a barn to automatic daily deposits.

## Why Available can be $0 while the invoice is paid

`GET /api/workspace/billing/payouts` used to show the ledger as Available after `payout_delay_days` (2 calendar days). Stripe can still hold that money in the connected account's pending balance. New connected accounts usually wait about 7 days from the first live payment before the first standard payout. After that, US card funds are typically available in about 2 business days. The date that matters is Stripe's `available_on`, not a guessed delay.

Available is now `min(ledger available, Stripe available)`. Anything the barn still holds that Stripe will not pay out is `pending`. If Stripe cannot be read, Available is 0 and `processorBalanceKnown` is false.

`POST /api/workspace/billing/payouts` checks Stripe before it starts a payout. A replay of the same idempotency key still returns the original payout. If Stripe cannot be reached, the API answers 503 `payout_balance_unavailable` and does not create a payout.

## `GET /api/workspace/billing/payouts`

Existing `balance.available`, `pending`, `gross`, `fees`, `refunds`, `disputes`, `paidOut`, and `test` stay. Existing payout fields stay: `id`, `amount`, `status`, `destination`, `arrivesOn`, `failureMessage`, `createdAt`, `test`.

Added on `balance`:

| Field | Meaning |
| --- | --- |
| `availableOn` | `YYYY-MM-DD` from Stripe pending `available_on`, or `null` |
| `firstPayoutWaiting` | `true` if Stripe has no paid payout on this account, `false` if it has, `null` if unknown |
| `processorBalanceKnown` | `false` when Stripe could not be read |
| `breakdown` | See below |

Added on the response: `payments` (succeeded payments with payout status). Each payout adds `coveredKnown`, `payments`, `breakdown`, and `netDeposit`.

`GET /api/workspace/billing/payouts/:id` returns `{ payout }`.
`GET /api/workspace/billing/payments/:id` returns `{ payment }`.
`GET /api/workspace/billing/overview` uses the same capped `balance`.
`GET /api/workspace/billing/invoices/:id` keeps invoice `total` / `paid` / `due` as the invoice amount. Nested `payments` gain `breakdown`, `payoutStatus`, and `availableOn`.
`GET /api/workspace/billing/payments` keeps `fee` / `net` / `feeCents` / `netCents` and adds the same payment fields.

## Breakdown

All figures are cents.

```
{
  invoiceAmount,    // invoice share of the charge
  cardFeePaid,      // surcharge the client paid on top
  processingFee,    // card/ACH processing, or null
  stayblzFee,       // Stayblz platform fee, or null
  combinedFee,      // set only when the split is unknown
  barnKeeps,        // charged minus the application fee
  refunded,
  disputed,
  remaining,        // barnKeeps - refunded - disputed
  splitKnown
}
```

When `splitKnown` is false, show one combined fee line. Do not invent a processing vs Stayblz split.

`invoiceAmount + cardFeePaid` is the amount charged. The invoice itself stays paid at the invoice amount.

## Payment payout status

`payoutStatus`: `pending` | `available` | `paid_out` | `offline` | `refunded` | `disputed`.
`availableOn` is set only for `pending` when a date is known.

Payout coverage is oldest remaining net first. If a paid payout cannot be matched to the cent, `coveredKnown` is false and `payments` is empty.

## Owner alert

The existing in-app "Invoice paid" / "Payment received" alert to barn owner and managers adds when the money is expected to be available, and that the first payout usually takes about 7 days when `firstPayoutWaiting` is true. No date is added unless Stripe (or, in test mode, the ledger) provided one. The client's receipt is unchanged. No new email or SMS.
