# Anna, the Barn Office assistant

Anna is the paid chat assistant for a barn's owner or managers. Off unless `FEATURE_BARN_ASSISTANT` is exactly `on`. `GET /api/features` then reports `barnAssistant: true`.

The website panel lives on `/workspace/billing`. Keys stay on the API. Nothing in this feature belongs in a `VITE_*` variable.

## What it does

The owner types or speaks. The API plans one intent, reads only that stable's billing rows, and answers. A send, a new invoice batch, a promise, or a schedule change comes back as a confirm card. The write runs only after `POST /api/workspace/billing/assistant/actions/:id/confirm`. Confirm claims the card first (`pending` → `in_progress`) so a second tap cannot send or bill twice. A failed run is stored as `failed`.

Reads such as "who owes me money?" do not need a card. A billing or setup-status question is answered even while the barn setup walkthrough is in progress, and that question is never saved as a horse name. Those read-only questions load this barn's receivables, overdue clients, recent invoices, schedules, day rates, and setup checklist, then ask the configured chat model for a short answer grounded in those numbers. If the model is unavailable, Anna still answers from the same live summary.

An approved monthly schedule is a standing rule. On the chosen day the job only stages a confirm card. Charges, draft invoices, and any send run only after the owner confirms that card for this run. Saving the schedule does not send invoices by itself. Say the amount, such as `$800`, when you ask Anna to bill on the 1st.

## Paid access

Stayblz prices stay config-driven: `$49.00` per month (`BARN_ASSISTANT_PRICE_CENTS_MONTHLY`, default 4900), `$490.00` per year (`BARN_ASSISTANT_PRICE_CENTS_YEARLY`), founding `$29.00` per month for 3 months, and an optional `$79.00` plus tier. The consent catalog uses the monthly figure.

Anna pricing is on hold unless `FEATURE_ANNA_PRICING` is exactly `on`. `/api/features` then reports `annaPricing`. While the flag is off, `barnAssistantOffer()` returns `approved: false` and `pricingHeld: true`, `POST /api/workspace/billing/feature-consents` refuses `barn_assistant` approvals, and Anna write actions plus confirm cards skip the 402 pricing gate. Per-barn isolation and the one-tap confirm before a send or a money move stay in place. When the flag is `on`, `approved` is `true` and the barn owner approves it the same way as Collections: a card or bank on file once paywalls are on, then a `paid_feature_consents` row for `barn_assistant`. Staff skip both. Jason creates the Stripe product and price in the Stripe dashboard if platform billing should charge that subscription. This change does not create a live Stripe product.

## Cost controls

- Per-stable hourly cap: `BARN_ASSISTANT_HOURLY_CAP` (default 40 turns).
- Per-stable daily cap: `BARN_ASSISTANT_DAILY_CAP` (default 200 turns).
- The model is asked only when the built-in planner does not already know the request. Tests never call a model.

The assistant reuses `STAYBLZ_AI_API_KEY`, then `XAI_API_KEY`, then `OPENAI_API_KEY`, the same Stayblz AI connection. Without a key the planner still answers.

## Migration

`migrations/202612290021_barn_assistant.sql` adds the assistant tables and widens `paid_feature_consents`. Pair: `migrations/202612290021_barn_assistant.down.sql`. `migrations/202612290022_barn_assistant_schedules.sql` adds monthly schedules and the `run_schedule` confirm kind. Pair: `migrations/202612290022_barn_assistant_schedules.down.sql`. Deploy does not apply them. Apply them by hand with Actions → "Apply Anna migrations" (`.github/workflows/apply-barn-assistant-migrations.yml`). Do not apply them until Jason approves.

## Teaching

Anna's help articles live in `src/lib/annaKnowledge.ts`. Each one names a real screen: Overview, Clients, horses and shares, Charges, Invoices, pay links, the client page as the statement, Stripe setup, Payouts, Nominations, and late payments. She does not invent a QuickBooks-style statement file. `GET /setup` returns the Barn Office checklist from this barn's own rows.

## Routes

All under `/api/workspace/billing/assistant`, behind sign-in, `requireStable`, and owner/manager:

- `GET /` status, Anna's welcome, suggested prompts, help, and checklist
- `GET /setup` Barn Office checklist
- `POST /chat` `{ message, threadId? }`
- `POST /actions/:id/confirm`
- `POST /actions/:id/cancel`
- `GET /audit`
