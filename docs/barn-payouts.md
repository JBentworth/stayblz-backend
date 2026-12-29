# Barn Office payouts

Manual payouts stay. The owner still taps Pay out. Stayblz does not switch a barn to automatic daily deposits.

## Why Available can be $0 while the invoice is paid

`GET /api/workspace/billing/payouts` used to show the ledger as Available after `payout_delay_days` (2 calendar days). Stripe can still hold that money in the connected account's pending balance. New connected accounts usually wait about 7 days from the first live payment before the first standard payout. After that, US card funds are typically available in about 2 business days. The date that matters is Stripe's `available_on`, not a guessed delay.

Available is now `min(ledger available, Stripe available)`. Anything the barn still holds that Stripe will not pay out is `pending`. If Stripe cannot be read because of a timeout or outage, Available is 0 and `processorBalanceKnown` is false. If Stripe refuses the balance read for permissions (403), Stayblz falls back to the previous ledger Available, keeps the breakdown, and sets `processorBalanceFallback` to true.

`POST /api/workspace/billing/payouts` checks Stripe before it starts a payout. A replay of the same idempotency key still returns the original payout. If Stripe cannot be reached, the API answers 503 `payout_balance_unavailable` and does not create a payout. A permission refusal uses the ledger check instead, so barns are not locked out of payouts.

## `GET /api/workspace/billing/payouts`

Existing `balance.available`, `pending`, `gross`, `fees`, `refunds`, `disputes`, `paidOut`, and `test` stay. Existing payout fields stay: `id`, `amount`, `status`, `destination`, `arrivesOn`, `failureMessage`, `createdAt`, `test`.

Added on `balance`:

| Field | Meaning |
| --- | --- |
| `availableOn` | `YYYY-MM-DD` from Stripe pending `available_on`, or `null` |
| `firstPayoutWaiting` | `true` only while a first-payout wait is still plausible: Stripe has no paid payout, and either the first online payment is at most 14 days old or Stripe's pending date is at least 4 days away. `false` if a payout has already been paid or that wait is no longer plausible. `null` if unknown |
| `processorBalanceKnown` | `false` when Stripe could not be read |
| `processorBalanceFallback` | `true` when Stripe refused the balance read for permissions and Available fell back to the ledger |
| `breakdown` | See below |

Added on the response: `payments` (succeeded payments with payout status). Each payment includes `createdAt`. Each payout adds `coveredKnown`, `payments`, `breakdown`, and `netDeposit`.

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

The existing in-app "Invoice paid" / "Payment received" alert to barn owner and managers adds when the money is expected to be available, and that the first payout usually takes about 7 days when `firstPayoutWaiting` is true. No date is added unless Stripe (or, in test mode, the ledger) provided one. The client's receipt is unchanged. No new email or SMS. The payment response does not wait on Stripe. The receipt is sent before the Stripe timing lookup.

## Reads and Stripe

Invoice detail does not call Stripe when that invoice has no successful online payment. Overview, payments, and payouts reads may use a 15-second per-barn cache. `POST /payouts` always reads Stripe fresh. Read paths give Stripe 2 seconds and stop listing balance transactions once a page has no pending rows. A decoration failure leaves the original invoice, payments, or overview body in place.

## Stripe key permissions

Repo docs allow `STRIPE_SECRET_KEY` to be a secret key (`sk_…`) or a restricted key (`rk_…`). They do not say the live server is using a restricted key. `GET /api/pay/processor` reports `secretKeyKind` as `secret` or `restricted` without printing the key.

A restricted key used for Barn Office payouts needs, on the connected account:

- Balance: Read
- Balance transactions: Read
- Payouts: Read (first-payout check) and Write (the existing Pay out button)

If the balance read is refused for permissions, Stayblz logs `[billing] Stripe balance read failed` with Stripe's type, code, status, and request id, never the key, then falls back to the ledger and sets `processorBalanceFallback`. Actions → "Check Stripe balance permissions" is a hand-run read-only check that prints `ok` or `denied` for balance, balance transactions, and payouts. It does not print secrets or amounts. Do not run it until asked.

## Example `GET /api/workspace/billing/payouts`

```json
{
  "balance": {
    "available": 0,
    "pending": 960,
    "gross": 1030,
    "fees": 70,
    "refunds": 0,
    "disputes": 0,
    "paidOut": 0,
    "test": false,
    "availableOn": "2027-01-02",
    "firstPayoutWaiting": true,
    "processorBalanceKnown": true,
    "breakdown": {
      "invoiceAmount": 1000,
      "cardFeePaid": 30,
      "processingFee": 60,
      "stayblzFee": 10,
      "combinedFee": null,
      "barnKeeps": 960,
      "refunded": 0,
      "disputed": 0,
      "remaining": 960,
      "splitKnown": true
    }
  },
  "payments": [
    {
      "id": "11111111-1111-4111-8111-111111111111",
      "invoiceId": "22222222-2222-4222-8222-222222222222",
      "invoiceNumber": "SQR-0005",
      "client": "Ann Client",
      "amount": 1030,
      "fee": 70,
      "net": 960,
      "feeCents": 70,
      "netCents": 960,
      "cardFee": 30,
      "platformFee": 10,
      "invoiceAmount": 1000,
      "refunded": 0,
      "status": "succeeded",
      "channel": "card",
      "createdAt": "2026-12-26T22:10:00.000Z",
      "payoutStatus": "pending",
      "availableOn": "2027-01-02",
      "breakdown": {
        "invoiceAmount": 1000,
        "cardFeePaid": 30,
        "processingFee": 60,
        "stayblzFee": 10,
        "combinedFee": null,
        "barnKeeps": 960,
        "refunded": 0,
        "disputed": 0,
        "remaining": 960,
        "splitKnown": true
      }
    }
  ],
  "payouts": [
    {
      "id": "33333333-3333-4333-8333-333333333333",
      "amount": 960,
      "status": "paid",
      "destination": { "bankName": "JPMORGAN CHASE BANK, NA", "last4": "0202" },
      "arrivesOn": "2027-01-04",
      "failureMessage": null,
      "createdAt": "2027-01-02T22:25:00.000Z",
      "test": false,
      "coveredKnown": true,
      "netDeposit": 960,
      "payments": [
        {
          "paymentId": "11111111-1111-4111-8111-111111111111",
          "invoiceNumber": "SQR-0005",
          "amount": 960,
          "breakdown": {
            "invoiceAmount": 1000,
            "cardFeePaid": 30,
            "processingFee": 60,
            "stayblzFee": 10,
            "combinedFee": null,
            "barnKeeps": 960,
            "refunded": 0,
            "disputed": 0,
            "remaining": 960,
            "splitKnown": true
          }
        }
      ],
      "breakdown": {
        "invoiceAmount": 1000,
        "cardFeePaid": 30,
        "processingFee": 60,
        "stayblzFee": 10,
        "combinedFee": null,
        "barnKeeps": 960,
        "refunded": 0,
        "disputed": 0,
        "remaining": 960,
        "splitKnown": true
      }
    }
  ]
}
```
