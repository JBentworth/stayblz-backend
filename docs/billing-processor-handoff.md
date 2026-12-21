# Connecting a real payment processor: handoff guide

For the developer who connects Stayblz Billing to a real payment processor (Stripe Connect is the expected choice).
Written 2026-12-03. Read `billing.md` first for the money rules; this guide is about the processor part.

**The short version:** everything around the processor is built and tested with the Stayblz test processor. You
write **one backend object** (`PaymentProvider`, ~300 lines for Stripe) and **one browser component + one function**
(the processor's hosted card fields and its bank-check step). You don't touch SQL, routes, the schedule, or the
dialogs. Then you test with the processor's **test keys** until everything below passes, and only then go live.

---

## 1. What's done and what's yours

| Piece | State | Where |
| --- | --- | --- |
| Money rules in SQL (cents, ledger, one payment in flight, idempotency, refunds, payouts, subscriptions, retries) | Done, tested | `migrations/202611210002_billing.sql`, `202612030001_billing_processor_ready.sql` |
| Test/live interlock (a payment is refused if the processor's mode isn't billing's mode) | Done, tested | `billing_pay_start` |
| Go-live cutover (test plans end, test cards removed, stables set up again, never back to test once real money moved) | Done, tested | `billing_set_mode`, Billing admin → Fees & settings → Go live |
| Bank check / 3-D Secure flow (pending + `needsAction`, browser check, 30-minute timeout) | Done, tested | engine `checkPayment`, schedule `reconcile`, `/payments/:id/check` routes |
| Webhook route: raw body, signature check hook, once-only events, handlers for payments / refunds / disputes / stable accounts / payouts | Done, tested | `routes/billingWebhook.ts`, `lib/billing/events.ts` |
| Disputes (chargebacks) on the ledger, refunds refused while disputed | Done, tested | `billing_dispute_update` |
| Payout dates from the processor, refunds within the balance, balance check before a bank payment, bounced banks blocked, disputed plans, pauses and holds | Done, tested | `migrations/202612290001_billing_payment_rules.sql`, `lib/billing/availability.ts`, engine `checkBankFunds` |
| A stable's processor account kept in step with the books after a dispute (processors that take disputes from Stayblz's balance) | Done, tested (pretend processor) | `lib/billing/disputeTransfers.ts`, `migrations/202612120004_billing_dispute_transfers.sql`, `migrations/202612140004_billing_dispute_retries.sql` |
| Refunds and payouts that fail days later | Done, tested | `billing_refund_update`, `billing_payout_update` |
| Stable processor accounts: create, onboarding link, status, pause/resume | Done (test processor), tested | `routes/stableBilling.ts` (`/setup`, `/setup/onboarding`, `/setup/refresh`) |
| New stable owner never inherits the old owner's processor account | Done, tested | trigger `billing_owner_changed` |
| Browser: fields switch, processor config, bank-check dialog, go-live button, processor health panel | Done, tested (Playwright) | `stayblz-frontend/src/components/billing/processor/`, `CardFields.tsx`, `admin/AdminProcessor.tsx` |
| **The processor's server calls** | **Yours** | new `src/lib/billing/stripeProvider.ts` + one line in `provider.ts` |
| **The processor's hosted card fields + bank-check step in the browser** | **Yours** | new `src/components/billing/processor/StripeFields.tsx` + entries in `processor/hosted.ts` |
| **CSP for the processor's script/frames** | **Yours** | `stayblz-frontend/vercel.json` + `tests/security-headers.spec.ts` |
| Card reader (in person) | Not built (needs the processor's reader kit, e.g. Stripe Terminal). The UI hides "Card reader" for any real processor. | later |

---

## 2. How Stayblz Billing works (the flows)

### Who pays whom

| Money path | Payer | Receiver | Fee | API |
| --- | --- | --- | --- | --- |
| Plans (STAYBLZ TV Pass $12/month, Stallion Showcase) | a member | Stayblz | none (it's Stayblz's sale) | `/api/billing/subscriptions` |
| One-time products (featured Marketplace listing / stallion) | a member | Stayblz | none | `/api/billing/purchases` |
| A stable's invoice ("Barn office": trainer bills an owner) | the client (with or without an account) | the stable | Stayblz's fee per channel (card 2.99%, ACH 1%, keyed 3.5%, reader 2.5%: boss's proposal, see §9) | `/api/billing/invoices/:id/pay`, pay link `/api/pay/:token/pay`, autopay, staff-taken `/api/workspace/billing/invoices/:id/payments` |
| Payout | the stable's balance | the stable's bank | none | `/api/workspace/billing/payouts` (owner only) |
| Refund | Stayblz or the stable | back to the payer | Stayblz's fee is not returned | stable: `/api/workspace/billing/payments/:id/refund`; Stayblz's own sales: `/api/admin/billing/payments/:id/refund` |

With Stripe Connect that maps to **destination charges**: the charge is made on Stayblz's platform account with
`transfer_data.destination` = the stable's connected account and `application_fee_amount` = Stayblz's fee. Stayblz's
own sales are normal charges (no destination).

### One payment, start to finish

```
browser ──POST pay──▶ route ──▶ engine.payInvoice
                                 1. SQL billing_pay_start: lock the invoice, check processor + mode (the interlock),
                                    check the stable can take payments, record a PENDING payment with the browser's
                                    idempotency key (same key again = the same payment back)
                                 2. provider.charge(request)          ← YOUR CODE (idempotency key = our payment id)
                                 3. SQL billing_pay_finish(outcome):
                                      succeeded       → invoice paid, ledger rows, plan/purchase switched on, alerts
                                      processing      → bank transfer on its way (webhook or settle sweep finishes it)
                                      requires_action → still pending, needsAction; route answers 202 + action
                                      failed          → payment failed, invoice still open (402 to the browser)
```

* **One payment in flight per invoice** (unique index): double clicks, two tabs and retries can't pay twice.
* **Crash between 2 and 3:** the payment stays pending. Every minute the schedule (`lib/billing/schedule.ts`) asks the
  processor again **with the same key and the same request** (off-session flag included) → the same answer → finished
  once. A processor refuses a different request under a used key, so the request must never change between tries.
  Processors forget keys (Stripe: after 24 hours at the earliest), so after `RESEND_WINDOW_MS` (12 hours) the schedule
  stops sending and asks `provider.findCharge` instead: found → finished with it; not found → failed, nothing charged.
* **Bank check (3-D Secure):** `charge` returns `requires_action` + `clientSecret` → the API answers **202** with
  `action: { type: "confirm", paymentId, clientSecret }` → the browser runs the processor's step
  (`HOSTED_ACTIONS[provider]`) → calls `POST /api/billing/payments/:id/check` (pay links:
  `POST /api/pay/:token/payments/:id/check`) → the API calls `provider.retrieve()` and finishes it. The webhook can
  finish it too (whoever is first wins; the second changes nothing). Not finished in 30 minutes → the schedule calls
  `provider.cancel()` → failed "authentication_timeout", nothing charged.
* **Automatic charges** (renewals, autopay, retries) are sent with `offSession: true`: a card that needs a bank check
  must then fail with `failureCode: "authentication_required"` (never `requires_action`); the person is told to pay
  it themselves in Billing.
* **Before a bank payment:** `engine.checkBankFunds` calls `provider.checkFunds`. `ok: false` → nothing is recorded or
  charged, the payer reads why and is asked for a card. A throw → "couldn't check", nothing charged either.
* **Bank transfers (ACH):** `processing` until they clear. Nothing reaches a balance until `succeeded`. A transfer
  returned before clearing → failed, invoice due again, stable + payer alerted. One returned *after* clearing arrives
  as a dispute (Stripe reports late ACH returns as disputes).

### Subscriptions

`billing_subscribe` → first invoice → payment (above). Renewal: the schedule's `cycle` opens the next period's invoice,
`collect` charges the plan's card (off-session). Fails → `past_due`, retries after 1, 2 and 4 days, then the plan ends.
Paying it yourself in Billing brings it back. Trials: once per plan family, needs a saved card. Details: `billing.md`.

### Saving a card or bank account

```
browser: POST /api/billing/methods/setup {type}   → API: ensureCustomer → provider.startSetup → { clientSecret }
browser: processor's fields confirm the setup      → a token (e.g. a PaymentMethod id)
browser: POST /api/billing/methods {type, token, holderName}
                                                   → API: provider.saveMethod (details FROM THE PROCESSOR) → row
```

On a pay link nobody is signed in: `POST /api/pay/:token/bank {name, email}` → `provider.startGuestSetup` makes a
customer for that one bill and returns its `clientSecret`; `describe({ guestOf })` then accepts the bank for that bill
only. Stripe emails the bank authorization to that address.

Only `brand`, `last4`, expiry and bank name are stored, plus the processor's id (`provider_ref`). One processor
customer per account and mode (`billing_provider_customers`).

### Stables (who gets paid)

Owner: Barn office → Settings → business details → **Set up payments** (`PUT /setup`) → `provider.createMerchant`
(Stripe: a connected account) → status `pending` until the processor says it can take payments → owner clicks
**Finish setup with Stripe** (`POST /setup/onboarding` → `provider.onboardingLink` → Stripe's pages) → back to
`/workspace/billing/settings?stable=…&onboarding=done` → `POST /setup/refresh` (and the `account.updated` webhook) →
`billing_merchant_status` → `charges_enabled` → card/bank payments work. Until then the stable can still **send**
invoices and record cash/cheques; the pay link tells clients card payments aren't available (`canPayOnline: false`).
When a stable changes owner, the processor account is detached and the new owner does the setup again.

### The ledger and balances

`billing_ledger` is append-only. Stable rows: `payment` (+), `fee` (−), `refund` (−), `refund_reversal` (+),
`dispute` (−), `dispute_fee` (−, only from before 202612290001: Stayblz pays it now), `dispute_reversal` (+), `payout` (−), `payout_reversal` (+). Platform rows: `sale`,
`fee_income`, `refund`, `dispute`, … A stable's balance = the sum of its rows **of the current mode** (test rows never
count once live). With Stripe destination charges the money actually sits in the connected account; the ledger is
Stayblz's mirror of it, and "Pay out" calls `provider.payout` (Stripe: a manual payout on the connected account).

### Test vs live

| | Test processor | Stripe, test keys | Stripe, live keys |
| --- | --- | --- | --- |
| `BILLING_PROVIDER` | unset / `test` | `stripe` | `stripe` |
| `provider.live` | false | false | **true** |
| Billing mode (DB) must be | test | test | **live** (superadmin "Go live") |
| Rows written | `provider='test', test=true` | `provider='stripe', test=true` | `provider='stripe', test=false` |

If the processor's mode and billing's mode disagree, **every card/bank payment is refused** (409
`billing_mode_mismatch`): deploying live keys can't take real money before the superadmin goes live, and going live
without live keys is refused. Cards saved with another processor or mode are hidden and refused
(`method_other_processor`); the person adds the card again.

---

## 3. The contract you implement (`src/lib/billing/provider.ts`)

Read the comments in `provider.ts`; they are the spec. The five rules:

1. **Idempotent.** `charge` / `refund` / `payout` / `moveDisputeFunds` get our row id as `idempotencyKey`. Pass it as
   the processor's idempotency key. The same call again must return the same object. A processor that forgets keys
   (Stripe) must also implement `findCharge` and `findRefund`, and `moveDisputeFunds` must find a movement its key
   already made before sending again.
2. **Declines are answers.** A declined card → `{ status: "failed", failureCode, failureMessage }`. The message is
   shown to the payer: plain English, never the processor's raw text.
3. **Throw = "we don't know".** Network errors and timeouts must throw. Never guess "failed".
4. **No card numbers, ever.** Only tokens and the processor's ids pass through. Don't log tokens, secrets or webhook bodies.
5. **`live` comes from the key** (`sk_live_…` → true), never from a separate setting.

Then register it:

```ts
// provider.ts
const PROCESSORS: Record<string, () => PaymentProvider> = {
  test: () => testProvider,
  stripe: () => stripeProvider(), // throws if STRIPE_SECRET_KEY / STRIPE_WEBHOOK_SECRET are missing
};
```

### Suggested Stripe mapping (check each call against Stripe's current docs)

| Method | Stripe |
| --- | --- |
| `name`, `live`, `label` | `"stripe"`, `STRIPE_SECRET_KEY.startsWith("sk_live_")`, `"Stripe"` |
| `payoutBankInStayblz` | `false` (Connect onboarding collects the bank) |
| `publicConfig()` | `{ provider: "stripe", live, label: "Stripe", publishableKey: STRIPE_PUBLISHABLE_KEY, payoutBankInStayblz: false }` |
| `createCustomer` | `customers.create({ email, name, metadata: { accountId } })` → `id` |
| `startSetup` | `setupIntents.create({ customer, usage: "off_session", payment_method_types: type === "bank" ? ["us_bank_account"] : ["card"] })` → `client_secret` |
| `saveMethod` | `paymentMethods.retrieve(token)`; check `pm.customer === customerRef` (attach if the flow didn't); details from `pm.card` (`brand`, `last4`, `exp_month`, `exp_year`) or `pm.us_bank_account` (`bank_name`, `last4`); `ref = pm.id` |
| `describe` | `paymentMethods.retrieve(token)` → details (null if it doesn't exist) |
| `removeMethod` | `paymentMethods.detach(ref)` |
| `charge` | `paymentIntents.create({ amount, currency: "usd", customer, payment_method: method.ref, confirm: true, off_session: offSession, payment_method_types: [card or us_bank_account], description, metadata, statement_descriptor_suffix, ...(merchant && { application_fee_amount: merchant.feeCents, transfer_data: { destination: merchant.ref } }) }, { idempotencyKey })`. Map `status`: `succeeded` → succeeded; `processing` → processing; `requires_action` → requires_action + `client_secret`; a `StripeCardError` (decline) or `requires_payment_method` → failed with plain words; off-session `authentication_required` → failed `"authentication_required"`. Keyed (phone) payments need MOTO (`payment_method_options.card.moto: true`), which Stripe must enable on the account. |
| `checkFunds` | The bank's `us_bank_account.financial_connections_account` → `financialConnections.accounts.retrieve` / `.refresh({ features: ["balance"] })` → enough in `balance`? Needs the `balances` permission in the setup, and in live mode the company's approved **Financial Connections registration** (Stripe Dashboard → Settings → Financial Connections) |
| `startGuestSetup` | `customers.create` (metadata: the bill) + a bank `setupIntents.create` |
| `availableOn` | The payment's transfer → `destination_payment` on the stable's account → its balance transaction's `available_on` |
| `retrieve` | `paymentIntents.retrieve(ref)` → same mapping (ignore `hint`) |
| `findCharge` | Only asked about payments at least 12 hours old: the PaymentIntent whose `metadata.paymentId` is our id (a search by metadata is fine at that age; with `customerRef`, a list by customer is exact) → same mapping; none → `null` |
| `cancel` | `paymentIntents.cancel(ref)` → failed `"authentication_timeout"` (if it had already succeeded, return succeeded) |
| `refund` | `refunds.create({ payment_intent: paymentRef, amount, refund_application_fee: false, ...(merchantRef && { reverse_transfer: true }) }, { idempotencyKey })` → `succeeded` / `pending` / `failed` |
| `retrieveRefund` | `refunds.retrieve(ref)` |
| `findRefund` | Asked before a never-answered refund is sent again: `refunds.list({ payment_intent })` (listed exactly, paged), the refund whose `metadata.refundId` is our id → same mapping; none → `null` |
| `createMerchant` | `accounts.create({ type: "express", country: "US", email, business_type, business_profile: { name: legalName }, capabilities: { card_payments: { requested: true }, transfers: { requested: true }, us_bank_account_ach_payments: { requested: true } }, settings: { payouts: { schedule: { interval: "manual" } }, payments: { statement_descriptor } }, metadata: { stableId } })` → `{ ref: account.id, state }` |
| `onboardingLink` | `accountLinks.create({ account, refresh_url, return_url, type: "account_onboarding" })` → `url` |
| `merchantStatus` | `accounts.retrieve(ref)` → `charges_enabled`, `payouts_enabled`, `requirements.currently_due` turned into plain words ("Confirm the owner's identity", "Add a bank account"), payout bank from `external_accounts` (bank name + last 4) |
| `payout` | `payouts.create({ amount, currency: "usd" }, { stripeAccount: merchantRef, idempotencyKey })` → `arrivesOn` from `arrival_date` |
| `moveDisputeFunds` | With destination charges Stripe takes a dispute (amount + fee) from Stayblz's platform balance, while the books take it from the stable. One movement per call, reported with `amountCents` (Stayblz records it and asks for the rest as a new move). `recover`: reverse the payment's transfer to the stable's account as far as it goes; when nothing is left to reverse, a debit of the stable's account for the rest (Stayblz's fee on that payment; the dispute fee is Stayblz's own). `return`: a transfer to the stable's account (`transfer_group` = the key). Idempotency key derived from `idempotencyKey`. Before sending, find what this key already made: its reversal (`listReversals`, metadata), its debit (`charges.search` by metadata), its transfer (`transfers.list` by group). Not enough available on the paying side → `{ ok: false }` (nothing moved; tried again hourly as a new move). Check reversals, account debits and negative-balance rules against Stripe's current Connect docs. |
| `parseWebhook` | `stripe.webhooks.constructEvent(raw, headers["stripe-signature"], secret)` (try the account secret, then the Connect secret). `test = !event.livemode`. Map: `payment_intent.succeeded/processing/payment_failed/requires_action` → `payment` (`paymentId` from `metadata.paymentId`); `refund.updated`/`refund.failed`/`charge.refund.updated` → `refund` (final states only); `charge.dispute.*` → `dispute` (`warning_needs_response`/`needs_response` → needs_response, `warning_under_review`/`under_review` → under_review, `won`, `lost`, `warning_closed` → closed; `fundsWithdrawn`/`fundsReturned` from `charge.dispute.funds_withdrawn` / `funds_reinstated`); `account.updated` → `merchant`; `payout.paid`/`payout.failed` → `payout`; anything else → `ignored`. Throw `WebhookRejected` on a bad signature. |

Stripe Dashboard → Developers → Webhooks: endpoint `https://api.stayblz-app.com/api/billing/webhook/stripe`, both
"Your account" and "Connected accounts" events. Locally: `stripe listen --forward-to localhost:4000/api/billing/webhook/stripe`.

---

## 4. The browser part (`stayblz-frontend/src/components/billing/processor/`)

Read `hosted.ts`; its comments are the spec.

* `HOSTED_FIELDS.stripe`: a `forwardRef` component that loads Stripe.js with `config.publishableKey` (from the API,
  never a `VITE_*` variable), draws the Payment Element (or Card Element + bank flow) and implements
  `collect({ purpose, startSetup })`:
  * `purpose: "save"` → `const { clientSecret } = await startSetup(type)` → `stripe.confirmSetup({ elements, clientSecret, redirect: "if_required" })`
    (banks: `collectBankAccountForSetup`) → `{ payload: { type, token: setupIntent.payment_method, holderName } }`.
  * `purpose: "pay"` (pay link without an account, card by phone) → `stripe.createPaymentMethod({ elements })` →
    `{ payload: { type, token: paymentMethod.id, holderName } }`.
  * A bank (either purpose) → `startSetup("bank", holder?)` → `collectBankAccountForSetup` → `confirmUsBankAccountSetup`.
    `holder` (name + email) only on a pay link without an account. `askEmail` = the form also offers an optional receipt
    email for a card; the answer carries it as `email`.
  * Bad input → `{ error: "plain words", field? }` (never throw for that).
* `HOSTED_ACTIONS.stripe = (config, clientSecret) => stripe.handleNextAction({ clientSecret })`.
* Every dialog already calls these through `CardFields` (ref) and `useBankCheck()`; you don't edit the dialogs.
* `vercel.json` CSP: add `https://js.stripe.com` to `script-src` and `frame-src`, `https://hooks.stripe.com` to
  `frame-src`, `https://api.stripe.com` to `connect-src`, then update `tests/security-headers.spec.ts`. Never loosen
  anything else.
* "Card reader" is hidden for real processors (`PaymentDialogs.tsx`, `readerAvailable`) until a reader kit is built.

---

## 5. Step by step

1. **Stripe account** (the boss's business): business details, bank, enable Connect (Express). Get **test** keys.
   Ask Stripe to enable MOTO if trainers will type cards in over the phone.
2. **Backend:** `npm i stripe`, write `src/lib/billing/stripeProvider.ts`, register it in `PROCESSORS`. Unit-test the
   status mapping (a small `tests/stripe_provider.test.cjs` with a fake Stripe client: no network in tests).
   Add `STRIPE_SECRET_KEY`, `STRIPE_PUBLISHABLE_KEY`, `STRIPE_WEBHOOK_SECRET` (+ Connect secret) to `.env.example` (empty)
   and `docs/production-config.md`.
3. **Frontend:** `npm i @stripe/stripe-js @stripe/react-stripe-js`, write `StripeFields.tsx`, register it in
   `hosted.ts`, update the CSP + its test.
4. **Local run with test keys:** `.env` `BILLING_PROVIDER=stripe` + test keys, `stripe listen …`. Go through §6.
5. **Staging/production with TEST keys** (billing stays in test mode): run §6 again on the real site. Check Billing
   admin → Fees & settings → **Payment processor** shows "Stripe · test keys", "Ready", and events arriving.
6. **Boss decisions** (§9) settled, legal pages updated (payments terms, refunds, privacy).
   **Before step 7, the website that says "Test" only on test invoices must be live** (2026-12-19, `isTestInvoice` in
   `billingApi.ts`; before it, every invoice, receipt and PDF said "Test" and "No real money moved"). It needs no
   migration: since `202612030001`, `billing_invoice_json` marks each invoice itself. Test = paid online with test money,
   or nothing paid online yet while billing is in test mode. So a test receipt stays a test one after Go live, and a
   stable's unpaid invoice becomes a real one. The dispute migrations `202612120004` and `202612140004` were applied to
   production on 2026-12-18.
7. **Go live:** put the **live** keys on the server (payments now refuse: mode mismatch, on purpose), then a
   superadmin clicks **Go live** in Billing admin. Every stable owner then clicks **Finish setup with Stripe**.
8. Watch the processor panel and `billing_events` for the first days.

## 6. "Done when" (run with test keys, both by API tests and by hand)

- [ ] Save a card; save a bank (Financial Connections); remove both. Brand/last4/expiry come from Stripe.
- [ ] Subscribe to the TV Pass with `4242…`; with `4000 0025 0000 3155` (bank check: approve and fail); with a declined card.
- [ ] A renewal (Billing admin → Test: renew now) with a card that needs a check fails with "authentication_required".
- [ ] A stable onboards (Express), pays by link as a guest, by saved card, by ACH (processing → cleared by webhook), by phone (MOTO).
- [ ] The Stripe dashboard shows the application fee = Stayblz's fee, and the transfer to the connected account.
- [ ] Refund part, then the rest (fee kept, transfer reversed); a refund that fails later comes back (`refund.failed`).
- [ ] A dispute (`4000 0000 0000 0259`): opened → balance down by the amount (Stayblz pays the fee), Refund hidden; won/lost by `stripe trigger`.
      The stable's connected account goes down by the same amount (and back up on a win), once.
- [ ] Payout from the connected account; a failed payout comes back. Before Stripe has released the money, the payment says
      which day it can be paid out and Pay out leaves it alone.
- [ ] Refund a stable's only payment in full (its Stripe balance is short by Stayblz's fee): the client gets all of it.
- [ ] Pay by bank on a pay link: Stripe's bank window, the authorization email, processing → cleared. A bank with too little
      money is refused before anything is charged.
- [ ] Pause payments, then one stable: new payments are refused in plain words, refunds still work.
- [ ] Kill the API between `charge` and finish (or make `charge` time out): the schedule finishes it once, never twice.
- [ ] Send the same webhook twice, out of order, and with a bad signature: applied once, bad one 400.
- [ ] `npm test` (backend) and the full Playwright run pass; `npm audit --omit=dev` = 0.

## 7. Rules you must not break

- Never let card numbers reach the API, logs, database or analytics. Hosted fields only.
- Never remove the idempotency keys, the one-payment-in-flight index or the interlock checks in `billing_pay_start`.
- Never compute money in floats; everything is integer cents; fees are computed in SQL (`billing_rate`).
- Never trust the browser for amounts, brand, last4, expiry or status: the server asks the processor.
- Never show processor error text to people; map it to plain words (`failureMessage`).
- Never log secrets, tokens, client secrets or raw webhook bodies (`tests/security.test.cjs` scans for this).
- Secrets only in the server `.env`. Both GitHub repos are public.
- Keep `tests/security.test.cjs` green: the webhook route is in `PUBLIC_ROUTES` on purpose; nothing else money-related is.

## 8. Testing without the network

`tests/billing_processor.test.cjs` shows how: `provider.setPaymentProviderForTests({ ...testProvider, name:
"fakepay", live: true, … })` swaps the processor; `signTestWebhook()` signs test webhooks
(`BILLING_TEST_WEBHOOK_SECRET`). Copy that pattern for Stripe: build the provider with a fake Stripe client object and
assert the calls it makes (idempotency key, fee, destination, `off_session`).

## 9. Decisions still needed from the boss (before live)

- **Payment company:** Stripe Connect fits (cards, ACH, payouts, onboarding, readers later).
- **Fees:** decided 2026-12-19, see `billing.md` → Fees. A superadmin enters them before going live.
- **Who is the merchant of record** on stable payments: Stayblz (destination charges, Stayblz's name on statements,
  Stayblz handles disputes) or the stable (`on_behalf_of`). Affects statements, liability and fees.
- **Dispute fee:** decided 2026-12-19: Stayblz pays it, the stable gives back the disputed payment only (built).
- **Prices:** featured listing/stallion ($9.99 / $29.99 placeholders), Stallion Showcase $25/month (draft).
- **Sales tax** on Stayblz's own plans (Stripe Tax) and **email receipts** (not built: alerts + receipt pages only).
- Card surcharging (passing fees to clients) is regulated by state: not built; needs a lawyer.

## 10. Quick answers

- *Where does a payment's status come from?* Only `billing_pay_finish`, called by the API, the schedule or a webhook.
- *What if the webhook arrives before the API's own answer?* Fine: whoever finishes first wins; the other is a no-op.
- *Can a test card pay a live bill?* No: the interlock refuses it, and going live removes test cards.
- *Can test money be paid out after going live?* No: balances only count the current mode's ledger rows.
- *What happens to open stable invoices at go-live?* They stay open; clients pay once the stable finishes setup (or
  the stable records cash/cheques). Autopay that used test cards is switched off.
- *What happens to coupons used in test mode?* Their redemptions still count ("once per account"); make new codes for launch if needed.
- *Where do admins see problems?* Billing admin → Fees & settings → Payment processor (mode match, webhook address,
  latest events, failed events, open disputes); `GET /api/admin/billing/disputes`; `billing_events`.
- *Why 409 and not 503 for "billing is changing over"?* The website treats 503 as "server down" and shows the
  connection banner.
