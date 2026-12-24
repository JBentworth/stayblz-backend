# Pay page: card processing fee

The backend can quote and charge the fee. The `/pay` page lives in stayblz-frontend and still needs these screens.

## Before the client confirms

1. `GET /api/pay/:token` now includes `cardFee`: `{ label: "Card processing fee", percentBps, fixedCents, maxBps, blockedStates, creditCardsOnly: true }`.
2. After Stripe returns a PaymentMethod, and before `POST /api/pay/:token/pay`, call `POST /api/pay/:token/quote` with `{ "paymentMethod": "pm_..." }`.
3. Show the invoice amount, and when `cardFeeCents` is greater than 0, a separate line **Card processing fee** and the new **Total**.
4. Debit, prepaid, bank, Connecticut, and Massachusetts quotes return `cardFeeCents: 0`. Do not show a fee line then.
5. `collecting: false` means the surcharge migration is not applied yet. Show the invoice total only.
6. The confirm button must use `totalCents` from the latest quote. If the client changes card, quote again.

## Receipt

A successful payment includes `cardFee`, `platformFee`, `invoiceAmount`, and `receipt` (Invoice, Card processing fee, Total) once migration `202612290020_card_surcharge.sql` is applied. Print the card fee line and the total. Do not print the Stayblz platform fee on the client receipt; that fee comes out of the barn's share.

## Barn Office

`GET /api/workspace/billing/invoices/:id` adds `displayStatus: "Disputed"` and `disputeRespondBy` while a dispute is open. Show that status and the evidence deadline. The notice is the existing in-app alert. Do not message the client automatically.

The barn toggle **Pass card fees to clients** needs column `billing_merchants.pass_card_fees` from the same migration. Default is on. Until the migration is applied, `STAYBLZ_PASS_CARD_FEES=off` turns the surcharge off for every barn.
