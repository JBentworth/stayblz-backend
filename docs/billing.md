# Stayblz Billing

Plans and subscriptions, saved cards and bank accounts, invoices and receipts, one-time purchases, stable billing
("Barn office": clients, owner shares, charges, invoices, pay links, payouts), refunds, a money ledger and admin
reports. Built 2026-11-21. Migration `migrations/202611210002_billing.sql`.

**It runs in test mode.** No payment processor is connected, so the Stayblz test processor
(`src/lib/billing/testProcessor.ts`) stands in: only the test numbers below work, nothing real is ever charged or
paid out, and every row is marked `test = true`. Real card numbers are refused in the browser before they're sent.

## Test cards and bank accounts

Any future expiry (e.g. 12/34), any 3-digit code (4 for American Express), any name.

| Card number | Result |
| --- | --- |
| 4242 4242 4242 4242 | Pays (Visa) |
| 5555 5555 5555 4444 | Pays (Mastercard) |
| 3782 822463 10005 | Pays (American Express) |
| 6011 1111 1111 1117 | Pays (Discover) |
| 4000 0566 5566 5556 | Pays (Visa debit) |
| 4000 0000 0000 0341 | Saves, then every charge is declined (try failed renewals) |
| 4000 0025 0000 3155 | The bank asks the payer to confirm each payment (3-D Secure); renewals with it fail |
| 4000 0000 0000 9995 | Declined: not enough money |
| 4000 0000 0000 0002 | Declined (refused when saving too) |
| 4000 0000 0000 0069 | Expired card |
| 4000 0000 0000 0119 | Processing error |

| Routing / account | Result |
| --- | --- |
| 110000000 / 000123456789 | Clears (after `bank_settle_minutes`, default 3 min in test) |
| 110000000 / 000222222227 | Enough money when checked, gone when the payment is taken: returned, and the account is blocked |
| 110000000 / 000333333339 | Refused by the balance check: not enough money, nothing is charged |
| 110000000 / 000444444448 | Refused by the balance check: the bank doesn't share the balance, nothing is charged |
| 110000000 / 000111111116 | Fails at once: account closed |

Payouts to `000111111116` fail (the money returns to the balance).

## Where things are

| Piece | File |
| --- | --- |
| Tables + all money-moving SQL | `migrations/202611210002_billing.sql` + `202612030001_billing_processor_ready.sql` (processor/mode on every row, interlock, go-live cutover, bank check, webhooks, disputes, late failures) + `202612120004_billing_dispute_transfers.sql` (a stable's processor account in step after a dispute) + `202612140004_billing_dispute_retries.sql` (refused moves tried again under a new key; moves that go through in part) + `202612290001_billing_payment_rules.sql` (payout dates from the processor, refunds within the balance, disputed sales, buying blocks, pauses and holds, blocked bank accounts) |
| Processor interface (the one place a real processor plugs in) | `src/lib/billing/provider.ts`; guide: **`docs/billing-processor-handoff.md`** |
| Test processor (implements the whole interface, incl. a pretend bank check and signed test webhooks) | `src/lib/billing/testProcessor.ts` |
| Processor webhooks `POST /api/billing/webhook/:provider` | `src/routes/billingWebhook.ts` → `src/lib/billing/events.ts` |
| Alerts after a payment/refund/dispute changes (shared by API, schedule, webhooks) | `src/lib/billing/outcomes.ts` |
| Pay / subscribe / purchase / refund / payout steps | `src/lib/billing/engine.ts` |
| Schedule (renewals, retries, bank clearing, crash recovery, autopay, payout dates) | `src/lib/billing/schedule.ts` (started in `index.ts`) |
| When a stable's payment can be paid out | `src/lib/billing/availability.ts` |
| Alerts (bell + push, kind `billing`) | `src/lib/billing/alerts.ts`, SQL `billing_alert` |
| Your billing `/api/billing` | `src/routes/billing.ts` |
| Stable billing `/api/workspace/billing` (owners + managers) | `src/routes/stableBilling.ts` |
| Pay links `/api/pay/:token` (no account needed) | `src/routes/pay.ts` |
| Admin `/api/admin/billing` | `src/routes/adminBilling.ts` |
| Tests | `tests/billing.test.cjs`, `billing_processor`, `billing_recovery`, `billing_rules` (real SQL in PGlite), `stripe_provider` (a stand-in Stripe client) |
| Frontend | `stayblz-frontend/src/components/billing/`, pages `Billing`, `BillingInvoice`, `PayLink`, `StableBilling`, `admin/BillingAdmin` |

## How money moves (the rules that keep it safe)

- **Whole cents** (bigint) everywhere; rates in basis points (299 = 2.99%); rounding is "half up" in SQL. No floats.
- **Start → processor → finish.** `billing_pay_start` locks the invoice and records a *pending* payment with the
  browser's idempotency key; the API asks the processor to charge, using the payment's id as the processor's
  idempotency key; `billing_pay_finish` applies the result (invoice, ledger, subscription, purchase effect) in one
  transaction.
- **No double charges.** A unique index allows only one payment in flight per invoice (`billing_payments_in_flight`);
  the same key returns the same payment; two clicks or two tabs → one charge, the other gets "already in progress".
- **Crash recovery.** If the server stops between processor and finish, the payment stays pending; the schedule's
  `reconcile` asks the processor again with the same key and the same request after 2 minutes (same answer, never a
  second charge). After 12 hours, when the processor may have forgotten the key, it looks the payment up instead
  (`findCharge`) and never sends it again. A refund that never got an answer is looked up first (`findRefund`) and sent
  again, with the same key, only if the processor never received it.
- **Disputes on a stable's payment.** The books take the disputed money from the stable's balance; Stayblz pays the
  processor's dispute fee. With a
  processor that takes disputes from Stayblz's own balance (Stripe destination charges), the same amount is then moved
  from the stable's processor account to Stayblz's (and back after a win), once, by the webhook or the schedule
  (`disputeTransfers.ts`, `billing_dispute_transfers`). One movement per try, each recorded for what it moved, so a part
  that went through is never sent again. A refused move is tried again an hour later as a new move (a new key);
  admins hear once while it's stuck.
- **Disputes on Stayblz's own sale.** Open: the plan stays on until the paid period ends and doesn't renew. Lost: the
  plan, or the rest of that purchase's featured days, ends at once. Either way that person can't buy from Stayblz until
  the dispute is won or any admin allows it (Billing admin → Blocked from buying → **Allow buying again**). Paying a
  stable's bills is never blocked by this.
- **Bank payments are checked first.** `checkBankFunds` asks the processor whether the account is open and has enough
  money (counting payments from it still on their way). Not enough, or the bank doesn't say: nothing is charged and the
  payer is asked for a card. The balance is compared and forgotten: never stored, logged or shown.
- **Bank transfers** are `processing` until they clear; nothing reaches the balance until then, and a plan or featured
  spot starts only then. A returned transfer makes the bill due again, tells the stable and the payer, and blocks that
  saved bank account (`billing_methods.blocked_at`) until the person connects a working one.
- **Ledger** (`billing_ledger`, append-only): stable `payment` (+), `fee` (−), `refund` (−), `payout` (−),
  `payout_reversal` (+); platform `sale`, `fee_income`, `refund`. A stable's balance is the sum of its rows;
  "available" once the processor says the payment can be paid out (`billing_payments.available_from`; the test processor
  uses `payout_delay_days`). Cash/cheques a stable records never touch it.
- **Refunds** return the full amount to the payer; Stayblz's fee isn't returned (the processor keeps its cost too).
  Stables refund their clients; admins refund only Stayblz's own sales. A stable's refund can't be more than its balance
  plus Stayblz's fee on that payment (`refund_over_balance`, with the most that can be refunded now).
- **Pausing (superadmins).** Everything (`billing_settings.paused`, Fees & settings) or one stable
  (`billing_merchants.payments_paused`, Stables): no new card or bank payments and no renewals; payments under way
  finish, refunds and cash/cheques still work, and nobody loses a plan over it. Renewals that came due are collected once
  payments are back on. `payouts_held` holds one stable's payouts; the money stays on its balance and its owner and
  managers see the reason.
- **Audit**: every change goes to `billing_events` (append-only). Financial tables have no foreign keys to accounts or
  stables, so records outlive a deleted account or stable.
- **Deleting a stable** (`delete_member_stable`, 202612020001) is refused while a payment, refund or payout is in
  progress or its balance isn't zero (1 to 99 cents left over is allowed: payouts start at $1.00). Unpaid invoices become
  `void`, partly paid ones `uncollectible`; both lose their pay link. Clients, charges, drafts, shares, autopay and
  payment setup go. `deleted_stables` keeps the name and contact details that receipts show.
- **Handing a stable over** clears its payout bank; the balance stays with the stable.
- **Privacy**: admins see stable payments as amount + fee + stable only; who paid a stable and for what stays with the
  stable (rule 3). No platform role opens a stable's invoices.

## Subscriptions

- One live plan per *family* (TV monthly or yearly, not both). Price locked at sign-up; catalog price changes reach
  new subscribers only. Periods count from an anchor (no 31st → 28th drift).
- Free trial once per family; needs a saved card; reminder 3 days before it ends.
- Renewal: the schedule opens the next period's invoice and charges the plan's card (or the default). Fails →
  `past_due` (access continues), retries after 1, 2 and 4 days, then the plan ends (`payment_failed`) and the invoice
  is `uncollectible`. Paying it yourself (Billing → Pay) brings the plan back at once.
- Cancel = at the end of the paid period (undo until then); unfinished or past-due plans end at once.
- Switch monthly ↔ yearly at the next renewal (no proration).
- Promo codes: % or $ off, once / N payments / forever, max uses, end date, one per account.
- Plans, prices, discount codes and free access are changed by superadmins only; other admins can see them.
- Admin **Test: renew now** moves a plan's clock to the end of its period and runs billing (test mode only).
- Seeded catalog: `tv_monthly` $12/month **on sale** (the boss's price); `tv_yearly` $120/year, `stallion_showcase`
  $25/month (for the Stallions section) as **drafts**; `listing_feature_7` $9.99 and `listing_feature_30` $29.99 on sale.
  Drafts are suggestions: admins put them on sale in Billing admin → Plans.

## Paid access (paywall)

`billing_settings.enforce_paywalls` (Billing admin → Fees & settings, superadmin). **Off by default**: everyone can
watch STAYBLZ TV as before, and plans can still be bought and tested. On: `/api/tv/playback` needs the `tv.watch`
feature (TV Pass or a free-access grant); staff can always watch. If billing can't be read, each person gets the same
answer as last time; someone not asked about before is let in, so paying people are never locked out by an outage.

## Stable billing ("Barn office")

Clients → owner shares per horse (basis points, up to 100%; the rest is the stable's) → charges (day rates, board,
vet, farrier, shipping, entry fees, jockey, supplies, breeding/stud fees, sales, credits) → **Bill owners** (one draft
per owner, each horse charge split by share, rounded per line) → send (number `PREFIX-0001`, pay link, the client's
Stayblz account sees it when the email matches) → paid by link (card/ACH, no account), saved card, autopay, card by
phone (keyed), card reader (simulated in test), or recorded cash/cheque (part payments allowed) → payout to the
stable's bank (owner only). CSV exports of payments and invoices for an accountant / QuickBooks.

## Fees: the boss's proposed rates vs. processor costs (checked 2026-11-21)

**Decided 2026-12-19:** online card 3.5% + 30¢, card by phone 4% + 30¢, bank 1% with a maximum, card reader 2.9% + 10¢
(not built yet), no fee on payouts; the stable pays the fee. A superadmin enters these in Billing admin → Fees & settings
before going live. The rest of this section is why the first proposal changed.

Seeded as first proposed: card 2.99%, ACH 1% no cap, keyed 3.50%, reader 2.50%. Cost estimates
use the processor's published US prices: online card 2.9% + 30¢, ACH 0.8% capped at $5, keyed ~3.4% + 30¢, in-person
2.7% + 5¢; Connect payouts add ~0.25% + 25¢ per payout and ~$2 per active stable per month.

What that means (Billing admin → Fees & settings shows it as a margin table):
- **Card 2.99%** loses money on every payment under about $333 (the 30¢ fixed cost). Add a fixed part, e.g. 2.99% + 30¢.
- **Reader 2.50%** always loses money (cost is 2.7% + 5¢). Needs at least ~2.9% + 10¢.
- **Keyed 3.50%** loses money under about $300. 3.5% + 30¢ fixes it.
- **ACH 1% no cap** is very profitable on big bills (a $50,000 sale → $500 fee vs ≤ $5 cost) but competitors usually
  cap ACH; a cap (e.g. $25–$50) may win big stables and horse sales.
- Card surcharging (passing the fee to the client) is regulated by state and card networks: not built, ask a lawyer.

## Going live (connecting a real processor)

Everything around the processor is built and tested (2026-12-03): processor + mode on every row and the interlock,
the go-live cutover, the bank check (3-D Secure), webhooks, disputes, refunds/payouts that fail later, stable processor
accounts and onboarding, and the browser's switch to a processor's hosted fields. What's left is the processor's own
calls (one `PaymentProvider` object) and its hosted card fields. **Step-by-step guide, Stripe mapping, "done when"
checklist and the boss's open decisions: `docs/billing-processor-handoff.md`.**

Test card for the bank check (test processor): **4000 0025 0000 3155** (asks the payer to confirm; automatic
charges with it fail with "authentication_required").

## Settings and environment

- `billing_settings` (one row): `mode`, `enforce_paywalls`, `fees`, `costs`, `payout_delay_days`, `bank_settle_minutes`,
  `paused` (+ `paused_at`, `pause_note`).
  `mode` changes only through `billing_set_mode` (Billing admin → Go live, superadmin; never back once real money moved).
- `BILLING_PROVIDER` picks the processor (default the test processor); `BILLING_TEST_WEBHOOK_SECRET` switches on the
  test processor's signed webhook (development only).
- `BILLING_SCHEDULE=off` stops the every-minute schedule (e.g. a second server). `BILLING_LINK_PAY_LIMIT`
  (default 12 per 10 minutes per address) is the pay-link card-testing guard; 8 tries per link per 10 minutes. Connecting
  a bank on a pay link: 10 per address and 6 per link an hour. Checking discount codes: 20 per person per 10 minutes.
- Deploy order: apply the migration **before** the backend (the marketplace list reads `featured_until`). Same for
  `202612290001_billing_payment_rules.sql`: the backend already running works with it, the new one needs it.
