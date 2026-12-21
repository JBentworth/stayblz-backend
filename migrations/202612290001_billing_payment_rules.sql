-- LOCAL until a release is approved. Apply after 202612280005 (and after 202612140004_billing_dispute_retries.sql),
-- BEFORE the backend that uses it. Safe for the backend already running: every function keeps its name and arguments.
-- Runs once, in one transaction. Removes no data. Undo: 202612290001_billing_payment_rules.down.sql.
--
-- Stayblz Billing, the payment rules decided on 2026-12-19:
--
--  1. Payouts wait for the processor. A stable's card/bank money can be paid out only once the processor says it is
--     available (billing_payments.available_from), not after an estimated number of days. The test processor keeps
--     its estimate. Payments from before this migration keep theirs.
--  2. A refund can't be bigger than the stable's balance, except by Stayblz's fee on that payment (the fee isn't
--     returned on a refund; it comes out of the stable's next payment).
--  3. Stayblz pays the processor's dispute fee. The stable gives back the disputed payment only.
--  4. A disputed plan payment: the plan stays on until the paid period ends and doesn't renew. When the dispute is
--     lost, the plan ends at once, or the rest of that purchase's featured days is taken back. That person can't buy
--     from Stayblz again until an admin allows it.
--  5. Payments can be paused: all of Stayblz, or one stable. Payouts can be held for one stable. Refunds keep
--     working, and nobody loses a plan over a pause.
--  6. A bank payment that comes back blocks that saved bank account until a working one is connected.
--  7. A pay link stops showing a paid bill 90 days after it was paid. A retry key only answers the payer it was made
--     for. Featured days bought with test money end when billing goes live.
--
-- RLS on, no browser grants, functions for the service role only (same as 202611210002_billing.sql).

begin;

-- ======================================================================================================
-- 1. Columns
-- ======================================================================================================
alter table public.billing_settings
  add column if not exists paused boolean not null default false,
  add column if not exists paused_at timestamptz,
  add column if not exists pause_note text not null default '' check (length(pause_note) <= 200);

alter table public.billing_merchants
  add column if not exists payments_paused boolean not null default false,
  add column if not exists payouts_held boolean not null default false,
  -- Why (shown to the stable's owner and managers).
  add column if not exists hold_note text not null default '' check (length(hold_note) <= 200),
  add column if not exists hold_at timestamptz;

-- When a stable's payment can be paid out, from the processor. available_pending = not said yet (ask again after
-- available_check_after).
alter table public.billing_payments
  add column if not exists available_from timestamptz,
  add column if not exists available_pending boolean not null default false,
  add column if not exists available_check_after timestamptz;
create index if not exists billing_payments_available on public.billing_payments (available_check_after nulls first)
  where available_pending;

-- A bank account that bounced (or was disputed). It stays in the list so the person sees why, and can't be charged.
alter table public.billing_methods
  add column if not exists blocked_at timestamptz,
  add column if not exists blocked_reason text check (blocked_reason is null or length(blocked_reason) <= 60);

-- An admin let this person buy from Stayblz again.
alter table public.billing_disputes
  add column if not exists cleared_at timestamptz,
  add column if not exists cleared_by uuid;
create index if not exists billing_disputes_own_sales on public.billing_disputes (payment_id)
  where stable_id is null and cleared_at is null;

alter table public.billing_subscriptions drop constraint if exists billing_subscriptions_cancel_reason_check;
alter table public.billing_subscriptions add constraint billing_subscriptions_cancel_reason_check
  check (cancel_reason in ('requested', 'payment_failed', 'replaced', 'admin', 'incomplete', 'test_mode_ended', 'disputed'));

-- ======================================================================================================
-- 2. Helpers
-- ======================================================================================================
-- What anyone may see of a payment method: never the processor's ids, nor where a receipt was sent.
create or replace function public.billing_method_public(p_method jsonb) returns jsonb
language sql immutable set search_path = '' as $$
  select p_method - 'ref' - 'customer' - 'receiptEmail'
$$;

-- A stable's money, row by row, with the time each row counts as available. Payments and their fee: when the
-- processor says so ('infinity' = it hasn't yet). Everything else (refunds, disputes, payouts): at once.
create or replace function public.billing_stable_money(p_stable uuid, p_test boolean)
returns table (entry text, amount_cents bigint, ready_at timestamptz)
language sql stable security definer set search_path = '' as $$
  select l.entry, l.amount_cents,
    case when p.available_pending then 'infinity'::timestamptz else coalesce(p.available_from, l.available_at) end
  from public.billing_ledger l
  left join public.billing_payments p on p.id = l.payment_id and l.entry in ('payment', 'fee')
  where l.holder = 'stable' and l.stable_id = p_stable and l.test = p_test
$$;

-- Can this person buy from Stayblz (plans, featured spots)? Not while one of their payments to Stayblz is disputed, or
-- after a dispute was lost, until an admin allows it. Paying a stable's bills is never blocked by this.
create or replace function public.billing_buying_blocked(p_account uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.billing_disputes d join public.billing_payments p on p.id = d.payment_id
    where p.account_id = p_account and d.stable_id is null and d.cleared_at is null
      and d.status in ('needs_response', 'under_review', 'lost')
      and d.test = (select s.mode = 'test' from public.billing_settings s where s.id))
$$;

-- Takes back what's left of the featured days one purchase bought (lost to a chargeback, or bought with test money).
-- Days already used, and days other purchases bought, stay. Twice does nothing more. True = something was taken back.
create or replace function public.billing_feature_take_back(p_invoice uuid) returns boolean
language plpgsql security definer set search_path = '' as $$
declare inv public.billing_invoices; cat public.billing_catalog; starts timestamptz; ends timestamptz; rest interval;
begin
  select * into inv from public.billing_invoices where id = p_invoice and kind = 'purchase' and status = 'paid' for update;
  if not found then return false; end if;
  select * into cat from public.billing_catalog where id = inv.catalog_id;
  if cat.effect_days is null then return false; end if;
  -- Purchases from before 202612290001 don't say which days they bought: counted from when they were paid.
  starts := coalesce(inv.period_start, inv.paid_at, inv.created_at);
  ends := coalesce(inv.period_end, starts + make_interval(days => cat.effect_days));
  rest := ends - greatest(now(), starts);
  if rest <= interval '0' then return false; end if;
  if cat.effect = 'marketplace_feature' and inv.target ? 'listingId' then
    update public.marketplace_listings set featured_until = greatest(now(), featured_until - rest)
     where id = (inv.target ->> 'listingId')::uuid and featured_until > now();
  elsif cat.effect = 'stallion_feature' and inv.target ? 'stallionId' then
    update public.stallions set featured_until = greatest(now(), featured_until - rest)
     where id = (inv.target ->> 'stallionId')::uuid and featured_until > now();
  end if;
  update public.billing_invoices set period_start = starts, period_end = greatest(now(), starts), updated_at = now() where id = inv.id;
  perform public.billing_event(null, inv.account_id, null, inv.id, null, 'purchase.ended', jsonb_build_object('product', cat.id));
  return true;
end $$;

-- A dispute on Stayblz's own sale. Open: the plan won't renew (it stays on until the paid period ends; one that was
-- already behind on its payment ends now). Lost: the plan, or the rest of the featured days, ends now.
create or replace function public.billing_disputed_sale(p_invoice uuid, p_lost boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare inv public.billing_invoices; s public.billing_subscriptions; plan text; busy boolean;
begin
  select * into inv from public.billing_invoices where id = p_invoice;
  if not found or inv.issuer <> 'stayblz' then return '{}'; end if;
  if inv.kind = 'purchase' then
    return jsonb_build_object('kind', 'purchase', 'ended', case when p_lost then public.billing_feature_take_back(inv.id) else false end);
  end if;
  select * into s from public.billing_subscriptions where id = inv.subscription_id for update;
  if not found or s.status = 'canceled' then return jsonb_build_object('kind', 'plan', 'ended', false); end if;
  select c.name into plan from public.billing_catalog c where c.id = s.plan_id;
  busy := exists (select 1 from public.billing_payments p join public.billing_invoices i on i.id = p.invoice_id
                   where i.subscription_id = s.id and p.status in ('pending', 'processing'));
  if p_lost or ((s.status in ('past_due', 'incomplete') or s.current_period_end <= now()) and not busy) then
    update public.billing_subscriptions set status = 'canceled', canceled_at = coalesce(canceled_at, now()), ended_at = now(),
      cancel_at_period_end = false, cancel_reason = 'disputed', pending_plan_id = null, updated_at = now() where id = s.id;
    update public.billing_invoices i set status = 'void', voided_at = now(), auto_collect = false, next_attempt_at = null, updated_at = now()
     where i.subscription_id = s.id and i.status = 'open' and i.amount_paid_cents = 0
       and not exists (select 1 from public.billing_payments p where p.invoice_id = i.id and p.status in ('pending', 'processing'));
    perform public.billing_event(null, s.account_id, null, inv.id, null, 'subscription.canceled',
      jsonb_build_object('plan', s.plan_id, 'reason', 'disputed'));
    return jsonb_build_object('kind', 'plan', 'ended', true, 'plan', plan);
  end if;
  update public.billing_subscriptions set cancel_at_period_end = true, canceled_at = coalesce(canceled_at, now()),
    cancel_reason = 'disputed', pending_plan_id = null, updated_at = now() where id = s.id returning * into s;
  update public.billing_invoices set auto_collect = false, next_attempt_at = null, updated_at = now()
   where subscription_id = s.id and status = 'open';
  perform public.billing_event(null, s.account_id, null, inv.id, null, 'subscription.cancel_scheduled',
    jsonb_build_object('plan', s.plan_id, 'reason', 'disputed'));
  return jsonb_build_object('kind', 'plan', 'ended', false, 'plan', plan, 'until', s.current_period_end);
end $$;

-- ======================================================================================================
-- 3. Existing functions, with the rules above (everything else in them is unchanged)
-- ======================================================================================================

create or replace function public.billing_payment_json(p public.billing_payments) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'id', p.id, 'invoiceId', p.invoice_id, 'stableId', p.stable_id, 'channel', p.channel,
    'method', public.billing_method_public(p.method), 'offlineKind', p.offline_kind, 'reference', p.reference,
    'amount', p.amount_cents, 'fee', p.fee_cents, 'net', p.amount_cents - p.fee_cents, 'refunded', p.amount_refunded_cents,
    'status', p.status, 'failureCode', p.failure_code, 'failureMessage', p.failure_message, 'test', p.test, 'auto', p.auto,
    'createdAt', p.created_at, 'finishedAt', p.finished_at, 'settlesAt', p.settles_at,
    'needsAction', p.needs_action and p.status = 'pending',
    -- A stable's payment: when its money can be paid out (null = the processor hasn't said yet, or not asked).
    'availableFrom', p.available_from, 'availablePending', p.available_pending,
    'dispute', (select jsonb_build_object('status', d.status, 'amount', d.amount_cents,
                  -- What the stable paid of the processor's dispute fee: nothing since 202612290001 (Stayblz pays it).
                  'fee', case when d.stable_id is null then d.fee_cents else coalesce((select -sum(l.amount_cents) from public.billing_ledger l
                    where l.dispute_id = d.id and l.holder = 'stable' and l.entry = 'dispute_fee'), 0) end,
                  'reason', d.reason, 'respondBy', d.respond_by)
                from public.billing_disputes d where d.payment_id = p.id order by d.created_at desc limit 1))
$$;

-- Everything the API needs to ask the processor for this payment (never sent to a browser).
create or replace function public.billing_charge_json(p public.billing_payments) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'paymentId', p.id, 'invoiceId', p.invoice_id, 'amount', p.amount_cents, 'currency', p.currency, 'fee', p.fee_cents,
    'channel', p.channel, 'provider', p.provider, 'test', p.test, 'auto', p.auto,
    'methodRef', p.method ->> 'ref', 'methodType', case when p.method ->> 'type' = 'bank' then 'bank' else 'card' end,
    'methodId', p.method_id, 'accountId', p.account_id, 'stableId', p.stable_id,
    'providerRef', p.provider_ref, 'needsAction', p.needs_action, 'createdAt', p.created_at,
    'expMonth', (select m.exp_month from public.billing_methods m where m.id = p.method_id),
    'expYear', (select m.exp_year from public.billing_methods m where m.id = p.method_id),
    -- A bank account connected on a pay link belongs to a guest customer at the processor, kept with the payment.
    'customerRef', case when p.method_id is null then p.method ->> 'customer' else
      (select c.ref from public.billing_provider_customers c
        where c.account_id = p.account_id and c.provider = p.provider and c.test = p.test) end,
    'merchantRef', (select m.account_ref from public.billing_merchants m where m.stable_id = p.stable_id),
    'statementName', (select m.statement_name from public.billing_merchants m where m.stable_id = p.stable_id),
    'receiptEmail', p.method ->> 'receiptEmail',
    'invoiceNumber', (select i.number from public.billing_invoices i where i.id = p.invoice_id),
    'issuer', (select i.issuer from public.billing_invoices i where i.id = p.invoice_id))
$$;

-- New: the pause switches, the buying block (not for renewals), blocked bank accounts, and a key only answers its payer.
create or replace function public.billing_pay_start(p_invoice uuid, p_payer uuid, p_channel text, p_method_id uuid,
  p_method jsonb, p_amount bigint, p_key text, p_actor uuid, p_auto boolean, p_offline_kind text, p_reference text,
  p_provider text, p_test boolean)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare inv public.billing_invoices; pay public.billing_payments; s public.billing_settings; m public.billing_merchants;
  bm public.billing_methods; due bigint; amt bigint;
begin
  if p_key is null or length(p_key) < 8 or length(p_key) > 120 then raise exception 'invalid_key'; end if;
  select * into pay from public.billing_payments where idempotency_key = p_key;
  if found then
    -- Someone else's key (or another bill's) never shows them this payment.
    if pay.invoice_id <> p_invoice or pay.account_id is distinct from p_payer then raise exception 'idempotency_conflict'; end if;
    select * into inv from public.billing_invoices where id = pay.invoice_id;
    return jsonb_build_object('payment', public.billing_payment_json(pay), 'invoice', public.billing_invoice_json(inv, false),
                              'replayed', true, 'paid', inv.status = 'paid', 'charge', public.billing_charge_json(pay));
  end if;
  select * into inv from public.billing_invoices where id = p_invoice for update;
  if not found then raise exception 'invoice_not_found'; end if;
  if inv.status <> 'open' then raise exception 'invoice_not_payable'; end if;
  if exists (select 1 from public.billing_payments where invoice_id = p_invoice and status in ('pending', 'processing')) then
    raise exception 'payment_in_progress';
  end if;
  due := inv.total_cents - inv.amount_paid_cents;
  if due <= 0 then raise exception 'invoice_not_payable'; end if;
  amt := coalesce(p_amount, due);
  if amt <= 0 or amt > due then raise exception 'invalid_amount'; end if;
  if p_channel not in ('card', 'bank', 'keyed', 'reader', 'offline') then raise exception 'invalid_channel'; end if;
  if p_channel in ('keyed', 'reader', 'offline') and inv.issuer <> 'stable' then raise exception 'invalid_channel'; end if;
  if p_channel <> 'offline' and amt <> due then raise exception 'invalid_amount'; end if;
  if p_channel in ('card', 'keyed', 'reader') and not inv.allow_card then raise exception 'method_not_accepted'; end if;
  if p_channel = 'bank' and not inv.allow_bank then raise exception 'method_not_accepted'; end if;
  if p_channel <> 'offline' and amt < 50 then raise exception 'amount_too_small'; end if;
  if p_channel = 'offline' and (p_offline_kind is null or p_offline_kind not in ('cash', 'check', 'bank_transfer', 'other')) then
    raise exception 'invalid_channel';
  end if;
  select * into s from public.billing_settings where id;
  if p_channel <> 'offline' then
    -- Payments paused by Stayblz (everything, or this stable). Cash and cheques can still be recorded.
    if s.paused then raise exception 'billing_paused'; end if;
    if inv.issuer = 'stayblz' and not coalesce(p_auto, false) and public.billing_buying_blocked(inv.account_id) then
      raise exception 'buying_blocked';
    end if;
    -- The interlock: the processor's mode must be billing's mode. Test money never counts in live mode and a
    -- real card is never charged while billing says "test".
    if p_provider is null or p_provider !~ '^[a-z][a-z0-9_]{1,30}$' or p_test is null or p_test <> (s.mode = 'test') then
      raise exception 'billing_mode_mismatch';
    end if;
    if p_method_id is not null then
      select * into bm from public.billing_methods where id = p_method_id;
      if not found or bm.status <> 'active' or bm.account_id is distinct from p_payer then raise exception 'method_not_found'; end if;
      if bm.provider <> p_provider or bm.test <> p_test then raise exception 'method_other_processor'; end if;
      if bm.blocked_at is not null then raise exception 'method_blocked'; end if;
    end if;
    if inv.issuer = 'stable' then
      select * into m from public.billing_merchants where stable_id = inv.stable_id;
      if not found or m.status <> 'active' or not m.charges_enabled or m.provider <> p_provider or m.test <> p_test then
        raise exception 'stable_cannot_take_payments';
      end if;
      if m.payments_paused then raise exception 'stable_on_hold'; end if;
    end if;
  end if;
  insert into public.billing_payments (invoice_id, stable_id, account_id, channel, method_id, method, offline_kind, reference,
    amount_cents, fee_cents, cost_cents, status, provider, test, auto, idempotency_key, created_by)
  values (inv.id, inv.stable_id, p_payer, p_channel, p_method_id, coalesce(p_method, '{}'),
    case when p_channel = 'offline' then p_offline_kind end, left(coalesce(p_reference, ''), 80),
    amt, case when inv.issuer = 'stable' then public.billing_rate(s.fees, p_channel, amt) else 0 end,
    public.billing_rate(s.costs, p_channel, amt), 'pending',
    case when p_channel = 'offline' then 'offline' else p_provider end,
    case when p_channel = 'offline' then s.mode = 'test' else p_test end,
    coalesce(p_auto, false), p_key, p_actor)
  returning * into pay;
  if p_channel = 'offline' then
    return public.billing_pay_finish(pay.id, 'succeeded', null, null, null, null) || jsonb_build_object('replayed', false);
  end if;
  return jsonb_build_object('payment', public.billing_payment_json(pay), 'invoice', public.billing_invoice_json(inv, false),
                            'replayed', false, 'paid', false, 'charge', public.billing_charge_json(pay));
end $$;

-- New: a bounced bank account is blocked, and a real processor's payment waits for its payout date.
create or replace function public.billing_pay_finish(p_payment uuid, p_status text, p_ref text, p_code text, p_message text,
  p_settles_at timestamptz) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare pay public.billing_payments; inv public.billing_invoices; s public.billing_settings; avail timestamptz; fully boolean := false;
  was text;
begin
  select * into pay from public.billing_payments where id = p_payment for update;
  if not found then raise exception 'payment_not_found'; end if;
  if pay.status in ('succeeded', 'failed') then
    select * into inv from public.billing_invoices where id = pay.invoice_id;
    return jsonb_build_object('payment', public.billing_payment_json(pay), 'invoice', public.billing_invoice_json(inv, false),
                              'paid', inv.status = 'paid', 'already', true);
  end if;
  if p_status = 'requires_action' then
    -- Only a payment that hasn't reached the processor's "processing" step can be waiting for the payer.
    if pay.status = 'pending' then
      fully := pay.needs_action; -- (reused as "was already waiting")
      update public.billing_payments set needs_action = true, provider_ref = coalesce(p_ref, provider_ref),
        settles_at = now() + interval '2 minutes' where id = p_payment returning * into pay;
      if not fully then
        perform public.billing_event(pay.created_by, pay.account_id, pay.stable_id, pay.invoice_id, pay.id, 'payment.needs_action',
          jsonb_build_object('amount', pay.amount_cents, 'channel', pay.channel));
      end if;
    end if;
    select * into inv from public.billing_invoices where id = pay.invoice_id;
    return jsonb_build_object('payment', public.billing_payment_json(pay), 'invoice', public.billing_invoice_json(inv, false), 'paid', false);
  end if;
  if p_status = 'processing' then
    update public.billing_payments set status = 'processing', needs_action = false, provider_ref = coalesce(p_ref, provider_ref),
      settles_at = coalesce(p_settles_at, now()) where id = p_payment returning * into pay;
    select * into inv from public.billing_invoices where id = pay.invoice_id;
    perform public.billing_event(pay.created_by, pay.account_id, pay.stable_id, pay.invoice_id, pay.id, 'payment.processing',
      jsonb_build_object('amount', pay.amount_cents, 'channel', pay.channel));
    return jsonb_build_object('payment', public.billing_payment_json(pay), 'invoice', public.billing_invoice_json(inv, false), 'paid', false);
  end if;
  if p_status = 'failed' then
    was := pay.status;
    update public.billing_payments set status = 'failed', needs_action = false, provider_ref = coalesce(p_ref, provider_ref),
      failure_code = left(coalesce(p_code, 'processing_error'), 60), failure_message = left(p_message, 300), finished_at = now()
      where id = p_payment returning * into pay;
    -- A bank payment that was accepted and then came back, or an account the bank says can't be used: that account
    -- isn't charged again until the person connects a working one.
    if pay.channel = 'bank' and pay.method_id is not null and (was = 'processing'
       or pay.failure_code in ('account_closed', 'no_account', 'bank_blocked', 'debit_not_authorized')) then
      update public.billing_methods set blocked_at = now(), blocked_reason = pay.failure_code
       where id = pay.method_id and type = 'bank' and blocked_at is null;
    end if;
    select * into inv from public.billing_invoices where id = pay.invoice_id;
    perform public.billing_event(pay.created_by, pay.account_id, pay.stable_id, pay.invoice_id, pay.id, 'payment.failed',
      jsonb_build_object('amount', pay.amount_cents, 'channel', pay.channel, 'code', pay.failure_code));
    return jsonb_build_object('payment', public.billing_payment_json(pay), 'invoice', public.billing_invoice_json(inv, false), 'paid', false);
  end if;
  if p_status <> 'succeeded' then raise exception 'invalid_status'; end if;

  select * into inv from public.billing_invoices where id = pay.invoice_id for update;
  update public.billing_payments set status = 'succeeded', needs_action = false, provider_ref = coalesce(p_ref, provider_ref),
    finished_at = now() where id = p_payment returning * into pay;
  fully := inv.amount_paid_cents + pay.amount_cents >= inv.total_cents;
  update public.billing_invoices set
    amount_paid_cents = amount_paid_cents + pay.amount_cents,
    status = case when fully then 'paid' else status end,
    paid_at = case when fully then now() else paid_at end,
    auto_collect = case when fully then false else auto_collect end,
    next_attempt_at = case when fully then null else next_attempt_at end,
    lock_until = null,
    updated_at = now()
  where id = inv.id returning * into inv;

  -- Money that passed through Stayblz goes on the ledger (offline money never did).
  if pay.channel <> 'offline' then
    select * into s from public.billing_settings where id;
    if inv.issuer = 'stable' then
      avail := now() + make_interval(days => s.payout_delay_days);
      -- A real processor says itself when this money can be paid out. Until it has, it isn't available
      -- (billing_stable_money); the date above is only the test processor's.
      if pay.provider <> 'test' then
        update public.billing_payments set available_pending = true, available_from = null where id = pay.id returning * into pay;
      end if;
      insert into public.billing_ledger (holder, stable_id, entry, amount_cents, invoice_id, payment_id, available_at, test)
        values ('stable', inv.stable_id, 'payment', pay.amount_cents, inv.id, pay.id, avail, pay.test);
      if pay.fee_cents > 0 then
        insert into public.billing_ledger (holder, stable_id, entry, amount_cents, invoice_id, payment_id, available_at, test)
          values ('stable', inv.stable_id, 'fee', -pay.fee_cents, inv.id, pay.id, avail, pay.test);
        insert into public.billing_ledger (holder, entry, amount_cents, invoice_id, payment_id, test)
          values ('platform', 'fee_income', pay.fee_cents, inv.id, pay.id, pay.test);
      end if;
    else
      insert into public.billing_ledger (holder, entry, amount_cents, invoice_id, payment_id, test)
        values ('platform', 'sale', pay.amount_cents, inv.id, pay.id, pay.test);
    end if;
  end if;
  if fully then perform public.billing_after_paid(inv.id); end if;
  perform public.billing_event(pay.created_by, pay.account_id, pay.stable_id, inv.id, pay.id, 'payment.succeeded',
    jsonb_build_object('amount', pay.amount_cents, 'fee', pay.fee_cents, 'channel', pay.channel, 'paid', fully));
  select * into inv from public.billing_invoices where id = inv.id;
  return jsonb_build_object('payment', public.billing_payment_json(pay), 'invoice', public.billing_invoice_json(inv, false), 'paid', fully);
end $$;

-- New: a purchase's invoice says which featured days it bought.
create or replace function public.billing_after_paid(p_invoice uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare inv public.billing_invoices; cat public.billing_catalog; days integer; starts timestamptz;
begin
  select * into inv from public.billing_invoices where id = p_invoice;
  if inv.kind = 'subscription' and inv.subscription_id is not null then
    update public.billing_subscriptions set
      status = 'active',
      periods = greatest(periods, coalesce(inv.period_index, periods)),
      current_period_start = inv.period_start,
      current_period_end = inv.period_end,
      updated_at = now()
    where id = inv.subscription_id and status in ('incomplete', 'trialing', 'active', 'past_due')
      and (current_period_end is null or inv.period_end >= current_period_end or status = 'incomplete');
  elsif inv.kind = 'purchase' then
    select * into cat from public.billing_catalog where id = inv.catalog_id;
    days := cat.effect_days;
    if cat.effect = 'marketplace_feature' and inv.target ? 'listingId' then
      update public.marketplace_listings
         set featured_until = greatest(coalesce(featured_until, now()), now()) + make_interval(days => days)
       where id = (inv.target ->> 'listingId')::uuid
      returning featured_until - make_interval(days => days) into starts;
    elsif cat.effect = 'stallion_feature' and inv.target ? 'stallionId' then
      update public.stallions
         set featured_until = greatest(coalesce(featured_until, now()), now()) + make_interval(days => days)
       where id = (inv.target ->> 'stallionId')::uuid
      returning featured_until - make_interval(days => days) into starts;
    end if;
    -- The days this purchase bought, so only they are taken back if the payment is lost to a chargeback.
    if starts is not null then
      update public.billing_invoices set period_start = starts, period_end = starts + make_interval(days => days), updated_at = now()
       where id = inv.id;
    end if;
  end if;
end $$;

-- New: available follows the processor's dates; upcoming = which day the pending money can be paid out.
create or replace function public.billing_balance(p_stable uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  with m as (select x.entry, x.amount_cents, x.ready_at
               from public.billing_stable_money(p_stable, (select s.mode = 'test' from public.billing_settings s where s.id)) x)
  select jsonb_build_object(
    'available', coalesce(sum(m.amount_cents) filter (where m.ready_at <= now()), 0),
    'pending', coalesce(sum(m.amount_cents) filter (where m.ready_at > now()), 0),
    -- When the pending money can be paid out: the next days with an amount each, and what has no day yet.
    'upcoming', coalesce((select jsonb_agg(jsonb_build_object('on', d.day, 'amount', d.amount) order by d.day) from (
        select (u.ready_at at time zone 'UTC')::date as day, sum(u.amount_cents) as amount from m u
         where u.ready_at > now() and u.ready_at < 'infinity' group by 1 order by 1 limit 5) d), '[]'),
    'noDayYet', coalesce(sum(m.amount_cents) filter (where m.ready_at = 'infinity'), 0),
    'gross', coalesce(sum(m.amount_cents) filter (where m.entry = 'payment'), 0),
    'fees', -coalesce(sum(m.amount_cents) filter (where m.entry = 'fee'), 0),
    'refunds', -coalesce(sum(m.amount_cents) filter (where m.entry in ('refund', 'refund_reversal')), 0),
    'disputes', -coalesce(sum(m.amount_cents) filter (where m.entry in ('dispute', 'dispute_fee', 'dispute_reversal')), 0),
    'paidOut', -coalesce(sum(m.amount_cents) filter (where m.entry in ('payout', 'payout_reversal')), 0),
    'test', (select s.mode = 'test' from public.billing_settings s where s.id))
  from m
$$;

-- New: only money the processor has made available, and not while Stayblz holds this stable's payouts.
create or replace function public.billing_payout_start(p_stable uuid, p_amount bigint, p_key text, p_actor uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare m public.billing_merchants; p public.billing_payouts; avail bigint; amt bigint; live_mode boolean;
begin
  if p_key is null or length(p_key) < 8 or length(p_key) > 120 then raise exception 'invalid_key'; end if;
  select * into p from public.billing_payouts where idempotency_key = p_key;
  if found then
    if p.stable_id <> p_stable then raise exception 'idempotency_conflict'; end if;
    return jsonb_build_object('payout', to_jsonb(p), 'replayed', true);
  end if;
  select s.mode = 'live' into live_mode from public.billing_settings s where s.id;
  select * into m from public.billing_merchants where stable_id = p_stable for update;
  -- A stable set up in test mode has no real account to pay out to.
  if not found or m.test = live_mode then raise exception 'payments_not_set_up'; end if;
  -- The processor decides (charges can be paused while payouts still work, and the other way round).
  if not m.payouts_enabled then raise exception 'payouts_not_enabled'; end if;
  -- Held by Stayblz (Billing admin). The money stays on the stable's balance.
  if m.payouts_held then raise exception 'payouts_held'; end if;
  -- A known payout bank (typed in for the test processor, or reported by the processor's onboarding) and somewhere
  -- to send it from. Handing a stable over clears both (see billing_owner_changed).
  if not (m.payout ? 'last4') or (m.payout_ref is null and m.account_ref is null) then raise exception 'no_payout_account'; end if;
  select coalesce(sum(x.amount_cents) filter (where x.ready_at <= now()), 0) into avail from public.billing_stable_money(p_stable, m.test) x;
  amt := coalesce(p_amount, avail);
  if amt < 100 then raise exception 'payout_too_small'; end if;
  if amt > avail then raise exception 'insufficient_balance'; end if;
  insert into public.billing_payouts (stable_id, amount_cents, status, destination, idempotency_key, created_by, test, provider)
    values (p_stable, amt, 'pending', m.payout, p_key, p_actor, m.test, m.provider) returning * into p;
  insert into public.billing_ledger (holder, stable_id, entry, amount_cents, payout_id, test)
    values ('stable', p_stable, 'payout', -amt, p.id, m.test);
  return jsonb_build_object('payout', to_jsonb(p), 'replayed', false, 'destinationRef', m.payout_ref,
    'merchantRef', m.account_ref, 'provider', m.provider);
end $$;

-- New: not more than the stable's balance plus Stayblz's fee on this payment.
create or replace function public.billing_refund_start(p_payment uuid, p_stable uuid, p_amount bigint, p_reason text, p_note text,
  p_key text, p_actor uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare pay public.billing_payments; r public.billing_refunds; pending bigint; amt bigint; most bigint;
begin
  if p_key is null or length(p_key) < 8 or length(p_key) > 120 then raise exception 'invalid_key'; end if;
  select * into r from public.billing_refunds where idempotency_key = p_key;
  if found then
    if r.payment_id <> p_payment then raise exception 'idempotency_conflict'; end if;
    select * into pay from public.billing_payments where id = r.payment_id;
    return jsonb_build_object('refund', to_jsonb(r), 'replayed', true, 'channel', pay.channel, 'paymentRef', pay.provider_ref,
      'offline', pay.channel = 'offline', 'provider', pay.provider, 'test', pay.test,
      'merchantRef', (select m.account_ref from public.billing_merchants m where m.stable_id = pay.stable_id));
  end if;
  select * into pay from public.billing_payments where id = p_payment for update;
  if not found then raise exception 'payment_not_found'; end if;
  if p_stable is null and pay.stable_id is not null then raise exception 'payment_not_found'; end if;
  if p_stable is not null and pay.stable_id is distinct from p_stable then raise exception 'payment_not_found'; end if;
  if pay.status <> 'succeeded' then raise exception 'not_refundable'; end if;
  -- A chargeback already takes the money back: refunding as well would pay the client twice.
  if exists (select 1 from public.billing_disputes d where d.payment_id = p_payment and d.status in ('needs_response', 'under_review', 'lost')) then
    raise exception 'payment_disputed';
  end if;
  if p_reason not in ('requested_by_customer', 'duplicate', 'fraudulent', 'service_issue', 'other') then raise exception 'invalid_reason'; end if;
  select coalesce(sum(amount_cents), 0) into pending from public.billing_refunds where payment_id = p_payment and status = 'pending';
  amt := coalesce(p_amount, pay.amount_cents - pay.amount_refunded_cents - pending);
  if amt <= 0 then raise exception 'not_refundable'; end if;
  if amt > pay.amount_cents - pay.amount_refunded_cents - pending then raise exception 'refund_too_large'; end if;
  -- A stable refunds from its own balance (money still on its way counts). It may go below zero only by Stayblz's fee
  -- on this payment, which isn't returned on a refund: that comes out of the stable's next payment. One refund or
  -- payout at a time per stable, so two can't both use the same money.
  if pay.stable_id is not null and pay.channel <> 'offline' then
    perform 1 from public.billing_merchants m where m.stable_id = pay.stable_id for update;
    select coalesce((select sum(x.amount_cents) from public.billing_stable_money(pay.stable_id, pay.test) x), 0)
         - coalesce((select sum(q.amount_cents) from public.billing_refunds q join public.billing_payments o on o.id = q.payment_id
                      where q.stable_id = pay.stable_id and q.status = 'pending' and o.channel <> 'offline' and o.test = pay.test), 0)
         + pay.fee_cents into most;
    if amt > most then
      raise exception 'refund_over_balance' using detail = greatest(least(most, pay.amount_cents - pay.amount_refunded_cents - pending), 0)::text;
    end if;
  end if;
  insert into public.billing_refunds (payment_id, invoice_id, stable_id, amount_cents, reason, note, status, idempotency_key,
    created_by, provider)
  values (pay.id, pay.invoice_id, pay.stable_id, amt, p_reason, left(coalesce(p_note, ''), 300), 'pending', p_key, p_actor, pay.provider)
  returning * into r;
  return jsonb_build_object('refund', to_jsonb(r), 'replayed', false, 'channel', pay.channel, 'paymentRef', pay.provider_ref,
    'offline', pay.channel = 'offline', 'provider', pay.provider, 'test', pay.test,
    'merchantRef', (select m.account_ref from public.billing_merchants m where m.stable_id = pay.stable_id));
end $$;

-- New: Stayblz pays the dispute fee; a dispute on Stayblz's own sale stops renewals, and ends the sale when lost.
-- Who bears the disputed payment itself is unchanged: the stable, or Stayblz for its own sales.
create or replace function public.billing_dispute_update(p_provider text, p_payment_ref text, p_dispute_ref text, p_status text,
  p_reason text, p_amount bigint, p_fee bigint, p_respond_by timestamptz, p_funds_withdrawn boolean, p_funds_returned boolean,
  p_fee_returned boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare pay public.billing_payments; d public.billing_disputes; fresh boolean := false; withdrew boolean := false;
  returned boolean := false; holder_stable uuid; was text; fee_holder_stable boolean; ended jsonb := '{}';
begin
  if p_status not in ('needs_response', 'under_review', 'won', 'lost', 'closed') then raise exception 'invalid_status'; end if;
  select * into pay from public.billing_payments where provider = p_provider and provider_ref = p_payment_ref for update;
  if not found then return jsonb_build_object('skipped', 'unknown_payment'); end if;
  select * into d from public.billing_disputes where provider = p_provider and provider_ref = p_dispute_ref for update;
  if not found then
    insert into public.billing_disputes (payment_id, invoice_id, stable_id, provider, provider_ref, status, reason, amount_cents,
      fee_cents, respond_by, test)
    values (pay.id, pay.invoice_id, pay.stable_id, p_provider, p_dispute_ref, p_status, left(coalesce(p_reason, ''), 60),
      least(greatest(coalesce(p_amount, pay.amount_cents), 1), pay.amount_cents), greatest(coalesce(p_fee, 0), 0), p_respond_by, pay.test)
    returning * into d;
    fresh := true;
  else
    was := d.status;
    -- A finished dispute doesn't reopen.
    update public.billing_disputes set
      status = case when d.status in ('won', 'lost', 'closed') then d.status else p_status end,
      reason = case when coalesce(p_reason, '') = '' then reason else left(p_reason, 60) end,
      fee_cents = greatest(fee_cents, coalesce(p_fee, 0)),
      respond_by = coalesce(p_respond_by, respond_by),
      updated_at = now()
    where id = d.id returning * into d;
  end if;
  holder_stable := pay.stable_id;
  if coalesce(p_funds_withdrawn, false) and not d.funds_withdrawn then
    if holder_stable is not null then
      insert into public.billing_ledger (holder, stable_id, entry, amount_cents, invoice_id, payment_id, dispute_id, test)
        values ('stable', holder_stable, 'dispute', -d.amount_cents, pay.invoice_id, pay.id, d.id, pay.test);
    else
      insert into public.billing_ledger (holder, entry, amount_cents, invoice_id, payment_id, dispute_id, test)
        values ('platform', 'dispute', -d.amount_cents, pay.invoice_id, pay.id, d.id, pay.test);
    end if;
    update public.billing_disputes set funds_withdrawn = true where id = d.id returning * into d;
    withdrew := true;
  end if;
  -- The processor's dispute fee is Stayblz's, for a stable's payment too (decided 2026-12-19). Once, whenever the
  -- processor first says how much it is.
  if d.funds_withdrawn and not d.funds_returned and d.fee_cents > 0
     and not exists (select 1 from public.billing_ledger l where l.dispute_id = d.id and (l.entry = 'dispute_fee'
       or (l.holder = 'platform' and l.entry = 'dispute' and -l.amount_cents > d.amount_cents))) then
    insert into public.billing_ledger (holder, entry, amount_cents, invoice_id, payment_id, dispute_id, test)
      values ('platform', 'dispute_fee', -d.fee_cents, pay.invoice_id, pay.id, d.id, pay.test);
  end if;
  if coalesce(p_funds_returned, false) and d.funds_withdrawn and not d.funds_returned then
    -- A returned fee goes back to whoever paid it (a stable only for a dispute from before 202612290001).
    fee_holder_stable := exists (select 1 from public.billing_ledger l where l.dispute_id = d.id and l.holder = 'stable' and l.entry = 'dispute_fee');
    if holder_stable is not null then
      insert into public.billing_ledger (holder, stable_id, entry, amount_cents, invoice_id, payment_id, dispute_id, test)
        values ('stable', holder_stable, 'dispute_reversal',
          d.amount_cents + case when coalesce(p_fee_returned, false) and fee_holder_stable then d.fee_cents else 0 end,
          pay.invoice_id, pay.id, d.id, pay.test);
    else
      insert into public.billing_ledger (holder, entry, amount_cents, invoice_id, payment_id, dispute_id, test)
        values ('platform', 'dispute_reversal', d.amount_cents, pay.invoice_id, pay.id, d.id, pay.test);
    end if;
    if coalesce(p_fee_returned, false) and not fee_holder_stable and d.fee_cents > 0 then
      insert into public.billing_ledger (holder, entry, amount_cents, invoice_id, payment_id, dispute_id, test)
        values ('platform', 'dispute_reversal', d.fee_cents, pay.invoice_id, pay.id, d.id, pay.test);
    end if;
    update public.billing_disputes set funds_returned = true where id = d.id returning * into d;
    returned := true;
  end if;
  if d.status in ('won', 'lost', 'closed') and d.closed_at is null then
    update public.billing_disputes set closed_at = now() where id = d.id returning * into d;
  end if;
  -- What it means for the payer of a Stayblz sale: no renewals while the bank decides; a lost dispute ends what was
  -- bought. Each step once, when the dispute gets there.
  if pay.stable_id is null and (fresh or was is distinct from d.status) and (d.status = 'lost' or (fresh and d.closed_at is null)) then
    ended := public.billing_disputed_sale(pay.invoice_id, d.status = 'lost');
    -- An admin's "may buy again" was for the open dispute: a lost one is for them to decide again.
    if d.status = 'lost' then
      update public.billing_disputes set cleared_at = null, cleared_by = null where id = d.id returning * into d;
    end if;
  end if;
  -- The bank account behind a disputed bank payment isn't charged again until it's connected again.
  if fresh and pay.channel = 'bank' and pay.method_id is not null and d.status <> 'closed' then
    update public.billing_methods set blocked_at = now(), blocked_reason = 'disputed'
     where id = pay.method_id and type = 'bank' and blocked_at is null;
  end if;
  perform public.billing_event(null, pay.account_id, pay.stable_id, pay.invoice_id, pay.id, 'dispute.' || d.status,
    jsonb_build_object('amount', d.amount_cents, 'fee', d.fee_cents, 'reason', d.reason, 'withdrawn', withdrew, 'returned', returned));
  return jsonb_build_object('dispute', jsonb_build_object('id', d.id, 'status', d.status, 'amount', d.amount_cents, 'fee', d.fee_cents,
      'reason', d.reason, 'respondBy', d.respond_by),
    'opened', fresh, 'withdrawn', withdrew, 'returned', returned, 'stableId', pay.stable_id, 'accountId', pay.account_id,
    'invoiceId', pay.invoice_id, 'invoiceNumber', (select i.number from public.billing_invoices i where i.id = pay.invoice_id),
    'changed', fresh or was is distinct from d.status, 'sale', ended);
end $$;

create or replace function public.billing_sub_resume(p_sub uuid, p_account uuid, p_actor uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare s public.billing_subscriptions;
begin
  select * into s from public.billing_subscriptions where id = p_sub and account_id = p_account for update;
  if not found then raise exception 'subscription_not_found'; end if;
  if s.status not in ('active', 'trialing') or not s.cancel_at_period_end then raise exception 'not_resumable'; end if;
  -- A disputed payment stops renewals until the bank decides (or an admin allows this person to buy again).
  if public.billing_buying_blocked(s.account_id) then raise exception 'buying_blocked'; end if;
  update public.billing_subscriptions set cancel_at_period_end = false, canceled_at = null, cancel_reason = null, updated_at = now()
    where id = s.id returning * into s;
  perform public.billing_event(p_actor, s.account_id, null, null, null, 'subscription.resumed', jsonb_build_object('plan', s.plan_id));
  return jsonb_build_object('subscription', public.billing_sub_json(s));
end $$;

-- New: no renewals while payments are paused; a disputed plan that is behind on its payment ends; a cancelled plan waits
-- for a payment under way, and its unpaid renewal is cancelled with it.
create or replace function public.billing_cycle(p_limit integer) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare s public.billing_subscriptions; nxt public.billing_catalog; created jsonb := '[]'; ended jsonb := '[]'; trials jsonb := '[]';
  inv_id uuid; n integer := least(greatest(coalesce(p_limit, 50), 1), 500);
  -- While payments are paused nothing renews (and nobody loses a plan over it); what was cancelled still ends.
  v_paused boolean := coalesce((select x.paused from public.billing_settings x where x.id), false);
begin
  for s in select * from public.billing_subscriptions
            where status in ('active', 'trialing') and current_period_end <= now() and (cancel_at_period_end or not v_paused)
            order by current_period_end limit n for update skip locked loop
    if s.cancel_at_period_end then
      -- A renewal payment under way (a bank payment takes days) decides first: paid = they have that period.
      if exists (select 1 from public.billing_payments p join public.billing_invoices i on i.id = p.invoice_id
                  where i.subscription_id = s.id and p.status in ('pending', 'processing')) then continue; end if;
      update public.billing_subscriptions set status = 'canceled', ended_at = s.current_period_end,
        canceled_at = coalesce(canceled_at, now()), cancel_reason = coalesce(cancel_reason, 'requested'), updated_at = now()
        where id = s.id;
      -- A renewal nobody has paid yet is never collected for a plan that has ended.
      update public.billing_invoices set status = 'void', voided_at = now(), auto_collect = false, next_attempt_at = null, updated_at = now()
        where subscription_id = s.id and status = 'open' and amount_paid_cents = 0;
      perform public.billing_event(null, s.account_id, null, null, null, 'subscription.ended', jsonb_build_object('plan', s.plan_id));
      ended := ended || jsonb_build_array(jsonb_build_object('id', s.id, 'accountId', s.account_id, 'planId', s.plan_id));
      continue;
    end if;
    if exists (select 1 from public.billing_invoices where subscription_id = s.id and status = 'open') then continue; end if;
    if s.pending_plan_id is not null then
      select * into nxt from public.billing_catalog where id = s.pending_plan_id;
      if found and nxt.status = 'active' and nxt.kind = 'plan' and nxt.family = s.family then
        update public.billing_subscriptions set plan_id = nxt.id, amount_cents = nxt.amount_cents, interval = nxt.interval,
          anchor_at = s.current_period_end, periods = 0, pending_plan_id = null, updated_at = now() where id = s.id;
        perform public.billing_event(null, s.account_id, null, null, null, 'subscription.plan_changed',
          jsonb_build_object('from', s.plan_id, 'to', nxt.id));
      else
        update public.billing_subscriptions set pending_plan_id = null where id = s.id;
      end if;
    end if;
    inv_id := public.billing_sub_invoice(s.id, true);
    created := created || jsonb_build_array(jsonb_build_object('invoiceId', inv_id, 'subscriptionId', s.id, 'accountId', s.account_id));
  end loop;
  -- A disputed plan that was mid-payment when the dispute opened and is still behind: it ends instead of retrying.
  for s in select * from public.billing_subscriptions where status = 'past_due' and cancel_reason = 'disputed'
            and not exists (select 1 from public.billing_payments p join public.billing_invoices i on i.id = p.invoice_id
                            where i.subscription_id = billing_subscriptions.id and p.status in ('pending', 'processing'))
            limit n for update skip locked loop
    perform public.billing_sub_cancel(s.id, null, true, null, 'disputed');
    ended := ended || jsonb_build_array(jsonb_build_object('id', s.id, 'accountId', s.account_id, 'planId', s.plan_id));
  end loop;
  -- A first payment never made: give up after a day.
  for s in select * from public.billing_subscriptions where status = 'incomplete' and created_at < now() - interval '1 day'
            and not exists (select 1 from public.billing_payments p join public.billing_invoices i on i.id = p.invoice_id
                            where i.subscription_id = billing_subscriptions.id and p.status in ('pending', 'processing'))
            limit n for update skip locked loop
    update public.billing_subscriptions set status = 'canceled', ended_at = now(), cancel_reason = 'incomplete', updated_at = now()
      where id = s.id;
    update public.billing_invoices set status = 'void', voided_at = now(), auto_collect = false, updated_at = now()
      where subscription_id = s.id and status = 'open';
  end loop;
  -- Trials ending within 3 days: one reminder each.
  for s in select * from public.billing_subscriptions where status = 'trialing' and not trial_alerted
            and trial_end <= now() + interval '3 days' and trial_end > now() limit n for update skip locked loop
    update public.billing_subscriptions set trial_alerted = true where id = s.id;
    trials := trials || jsonb_build_array(jsonb_build_object('id', s.id, 'accountId', s.account_id, 'planId', s.plan_id,
      'trialEnd', s.trial_end, 'amount', s.amount_cents));
  end loop;
  return jsonb_build_object('created', created, 'ended', ended, 'trialsEnding', trials);
end $$;

-- New: nothing while paused (all of Stayblz, or that stable); never a blocked bank account or a disputed plan.
create or replace function public.billing_collect_claim(p_limit integer) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare out jsonb := '[]'; i public.billing_invoices; mid uuid; m public.billing_methods;
begin
  -- Paused: nothing is charged and no try is used up. Everything due is collected once payments are back on.
  if (select x.paused from public.billing_settings x where x.id) then return out; end if;
  for i in select * from public.billing_invoices
            where status = 'open' and auto_collect and next_attempt_at <= now() and (lock_until is null or lock_until < now())
              and not exists (select 1 from public.billing_payments p where p.invoice_id = billing_invoices.id and p.status in ('pending', 'processing'))
              and not exists (select 1 from public.billing_merchants h where h.stable_id = billing_invoices.stable_id and h.payments_paused)
              and not exists (select 1 from public.billing_subscriptions g where g.id = billing_invoices.subscription_id and g.cancel_reason = 'disputed')
            order by next_attempt_at limit least(greatest(coalesce(p_limit, 20), 1), 100) for update skip locked loop
    update public.billing_invoices set lock_until = now() + interval '10 minutes' where id = i.id;
    mid := null;
    if i.kind = 'subscription' then
      select coalesce((select s.method_id from public.billing_subscriptions s join public.billing_methods bm on bm.id = s.method_id
                        where s.id = i.subscription_id and bm.status = 'active' and bm.blocked_at is null),
                      (select p.default_method_id from public.billing_profiles p join public.billing_methods bm on bm.id = p.default_method_id
                        where p.account_id = i.account_id and bm.status = 'active' and bm.blocked_at is null))
        into mid;
    elsif i.kind = 'stable' and i.account_id is not null then
      select a.method_id into mid from public.billing_autopay a join public.billing_methods bm on bm.id = a.method_id
       where a.account_id = i.account_id and a.stable_id = i.stable_id and bm.status = 'active' and bm.blocked_at is null;
    end if;
    select * into m from public.billing_methods where id = mid;
    out := out || jsonb_build_array(jsonb_build_object('invoiceId', i.id, 'kind', i.kind, 'accountId', i.account_id,
      'stableId', i.stable_id, 'subscriptionId', i.subscription_id, 'attempts', i.attempts,
      'method', case when mid is null then null else jsonb_build_object('id', m.id, 'type', m.type, 'ref', m.provider_ref,
        'brand', m.brand, 'last4', m.last4, 'bankName', m.bank_name, 'expMonth', m.exp_month, 'expYear', m.exp_year) end));
  end loop;
  return out;
end $$;

-- Pay link: what the person paying may see. Null when the link isn't (or is no longer) valid.
create or replace function public.billing_by_token(p_token text) returns jsonb
language sql stable security definer set search_path = '' as $$
  select (select (public.billing_invoice_json(i, true) - 'accountId' - 'clientId' - 'target' - 'autoCollect' - 'attempts' - 'nextAttemptAt')
      || jsonb_build_object('payments', coalesce((select jsonb_agg(jsonb_build_object('id', p.id, 'amount', p.amount_cents,
           'channel', p.channel, 'method', public.billing_method_public(p.method), 'status', p.status, 'refunded', p.amount_refunded_cents,
           'createdAt', p.created_at, 'failureMessage', p.failure_message) order by p.created_at desc)
           from public.billing_payments p where p.invoice_id = i.id and p.status <> 'pending'), '[]'))
    from public.billing_invoices i
    -- A paid bill stays open on its link as the receipt for 90 days; after that the link stops showing who paid what.
    where p_token ~ '^[0-9a-f]{64}$' and i.pay_token = p_token
      and (i.status = 'open' or (i.status = 'paid' and i.paid_at > now() - interval '90 days')))
$$;

create or replace function public.billing_admin_summary() returns jsonb
language sql stable security definer set search_path = '' as $$
  with cur as (select s.mode, s.mode = 'test' as t from public.billing_settings s where s.id)
  select jsonb_build_object(
    'mode', (select mode from cur),
    'sales', (select coalesce(sum(amount_cents), 0) from public.billing_ledger where holder = 'platform' and entry = 'sale' and test = (select t from cur)),
    'feeIncome', (select coalesce(sum(amount_cents), 0) from public.billing_ledger where holder = 'platform' and entry = 'fee_income' and test = (select t from cur)),
    'refunds', (select -coalesce(sum(amount_cents), 0) from public.billing_ledger where holder = 'platform' and entry in ('refund', 'refund_reversal') and test = (select t from cur)),
    'disputes', (select -coalesce(sum(amount_cents), 0) from public.billing_ledger where holder = 'platform' and entry in ('dispute', 'dispute_fee', 'dispute_reversal') and test = (select t from cur)),
    'openDisputes', (select count(*) from public.billing_disputes where status in ('needs_response', 'under_review') and test = (select t from cur)),
    'estimatedCost', (select coalesce(sum(cost_cents), 0) from public.billing_payments where status = 'succeeded' and channel <> 'offline' and test = (select t from cur)),
    'stableVolume', (select coalesce(sum(amount_cents), 0) from public.billing_payments where status = 'succeeded' and stable_id is not null and channel <> 'offline' and test = (select t from cur)),
    'offlineVolume', (select coalesce(sum(amount_cents), 0) from public.billing_payments where status = 'succeeded' and channel = 'offline' and test = (select t from cur)),
    'mrr', (select coalesce(sum(case when interval = 'year' then (amount_cents + 6) / 12 else amount_cents end), 0)
              from public.billing_subscriptions where status in ('active', 'past_due')),
    'subscriptions', (select coalesce(jsonb_agg(x order by x ->> 'planId'), '[]') from (
        select jsonb_build_object('planId', s.plan_id, 'name', c.name,
          'active', count(*) filter (where s.status = 'active'), 'trialing', count(*) filter (where s.status = 'trialing'),
          'pastDue', count(*) filter (where s.status = 'past_due'), 'canceled', count(*) filter (where s.status = 'canceled')) x
        from public.billing_subscriptions s join public.billing_catalog c on c.id = s.plan_id group by s.plan_id, c.name) y),
    'payments', (select jsonb_build_object('succeeded', count(*) filter (where status = 'succeeded'),
        'failed', count(*) filter (where status = 'failed'), 'processing', count(*) filter (where status in ('pending', 'processing')))
        from public.billing_payments where test = (select t from cur)),
    'stables', (select count(*) from public.billing_merchants where status = 'active' and test = (select t from cur)),
    'months', (select coalesce(jsonb_agg(jsonb_build_object('month', to_char(m, 'YYYY-MM'),
        'sales', (select coalesce(sum(amount_cents), 0) from public.billing_ledger where holder = 'platform' and entry = 'sale'
                   and test = (select t from cur) and created_at >= m and created_at < m + interval '1 month'),
        'feeIncome', (select coalesce(sum(amount_cents), 0) from public.billing_ledger where holder = 'platform' and entry = 'fee_income'
                   and test = (select t from cur) and created_at >= m and created_at < m + interval '1 month'),
        'refunds', (select -coalesce(sum(amount_cents), 0) from public.billing_ledger where holder = 'platform' and entry in ('refund', 'refund_reversal')
                   and test = (select t from cur) and created_at >= m and created_at < m + interval '1 month'),
        'stableVolume', (select coalesce(sum(amount_cents), 0) from public.billing_payments where status = 'succeeded' and stable_id is not null
                   and channel <> 'offline' and test = (select t from cur) and finished_at >= m and finished_at < m + interval '1 month')) order by m), '[]')
      from generate_series(date_trunc('month', now()) - interval '11 months', date_trunc('month', now()), interval '1 month') m))
$$;

-- ======================================================================================================
-- 4. Payout dates from the processor (asked when a payment goes through, then by the schedule)
-- ======================================================================================================
-- Payments whose date isn't known yet, for the processor in use (p_payment: just that one, now).
create or replace function public.billing_available_claim(p_provider text, p_test boolean, p_limit integer, p_payment uuid)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare out jsonb := '[]'; p public.billing_payments;
begin
  for p in select * from public.billing_payments
            where available_pending and status = 'succeeded' and provider = p_provider and test = p_test
              and case when p_payment is null then available_check_after is null or available_check_after <= now() else id = p_payment end
            order by available_check_after nulls first, finished_at
            limit least(greatest(coalesce(p_limit, 20), 1), 100) for update skip locked loop
    update public.billing_payments set available_check_after = now() + interval '10 minutes' where id = p.id;
    out := out || jsonb_build_array(jsonb_build_object('id', p.id, 'paymentRef', p.provider_ref));
  end loop;
  return out;
end $$;

-- The processor's date for a payment. The first answer stays.
create or replace function public.billing_payment_available(p_payment uuid, p_at timestamptz) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare p public.billing_payments;
begin
  if p_at is null or p_at = 'infinity' then raise exception 'invalid_input'; end if;
  update public.billing_payments set available_from = p_at, available_pending = false, available_check_after = null
   where id = p_payment and available_pending returning * into p;
  if not found then select * into p from public.billing_payments where id = p_payment; end if;
  return jsonb_build_object('availableFrom', p.available_from);
end $$;

-- ======================================================================================================
-- 5. Who can't buy from Stayblz, and letting them buy again (admins)
-- ======================================================================================================
create or replace function public.billing_buying_blocks() returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(x.person order by x.since desc), '[]') from (
    select max(d.created_at) as since, jsonb_build_object('accountId', p.account_id, 'email', coalesce(a.email, ''),
        'name', btrim(coalesce(a.first_name, '') || ' ' || coalesce(a.last_name, '')), 'since', max(d.created_at),
        'disputes', jsonb_agg(jsonb_build_object('invoiceNumber', i.number,
          'for', (select c.name from public.billing_catalog c where c.id = coalesce(i.catalog_id,
                   (select s.plan_id from public.billing_subscriptions s where s.id = i.subscription_id))),
          'amount', d.amount_cents, 'status', d.status, 'at', d.created_at) order by d.created_at desc)) as person
    from public.billing_disputes d
    join public.billing_payments p on p.id = d.payment_id
    join public.billing_invoices i on i.id = d.invoice_id
    left join public.accounts a on a.id = p.account_id
    where d.stable_id is null and d.cleared_at is null and d.status in ('needs_response', 'under_review', 'lost')
      and p.account_id is not null and d.test = (select s.mode = 'test' from public.billing_settings s where s.id)
    group by p.account_id, a.email, a.first_name, a.last_name) x
$$;

create or replace function public.billing_buying_clear(p_account uuid, p_actor uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare n integer;
begin
  with x as (update public.billing_disputes d set cleared_at = now(), cleared_by = p_actor, updated_at = now()
              from public.billing_payments p
             where p.id = d.payment_id and p.account_id = p_account and d.stable_id is null and d.cleared_at is null
               and d.status in ('needs_response', 'under_review', 'lost') returning 1)
  select count(*) into n from x;
  if n > 0 then perform public.billing_event(p_actor, p_account, null, null, null, 'buying.allowed', jsonb_build_object('disputes', n)); end if;
  return jsonb_build_object('cleared', n);
end $$;

-- ======================================================================================================
-- 6. Pausing payments and holding payouts (superadmins)
-- ======================================================================================================
create or replace function public.billing_pause(p_paused boolean, p_note text, p_actor uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare s public.billing_settings; was boolean;
begin
  select * into s from public.billing_settings where id for update;
  was := s.paused;
  update public.billing_settings set paused = coalesce(p_paused, false),
    paused_at = case when coalesce(p_paused, false) then case when was then paused_at else now() end end,
    pause_note = case when coalesce(p_paused, false) then left(coalesce(p_note, ''), 200) else '' end,
    updated_at = now(), updated_by = p_actor
   where id returning * into s;
  if was is distinct from s.paused then
    perform public.billing_event(p_actor, null, null, null, null, case when s.paused then 'billing.paused' else 'billing.resumed' end,
      jsonb_build_object('note', s.pause_note));
  end if;
  return jsonb_build_object('paused', s.paused, 'pausedAt', s.paused_at, 'note', s.pause_note, 'changed', was is distinct from s.paused);
end $$;

create or replace function public.billing_stable_hold(p_stable uuid, p_payments boolean, p_payouts boolean, p_note text, p_actor uuid)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare m public.billing_merchants; was_payments boolean; was_payouts boolean;
begin
  select * into m from public.billing_merchants where stable_id = p_stable for update;
  if not found then raise exception 'stable_not_found'; end if;
  was_payments := m.payments_paused;
  was_payouts := m.payouts_held;
  update public.billing_merchants set payments_paused = coalesce(p_payments, false), payouts_held = coalesce(p_payouts, false),
    hold_note = case when coalesce(p_payments, false) or coalesce(p_payouts, false) then left(coalesce(p_note, ''), 200) else '' end,
    hold_at = case when coalesce(p_payments, false) or coalesce(p_payouts, false) then coalesce(hold_at, now()) end,
    updated_at = now()
   where stable_id = p_stable returning * into m;
  perform public.billing_event(p_actor, null, p_stable, null, null, 'merchant.hold',
    jsonb_build_object('payments', m.payments_paused, 'payouts', m.payouts_held, 'note', m.hold_note));
  return jsonb_build_object('stableId', m.stable_id, 'paymentsPaused', m.payments_paused, 'payoutsHeld', m.payouts_held,
    'note', m.hold_note, 'since', m.hold_at, 'paymentsChanged', was_payments <> m.payments_paused,
    'payoutsChanged', was_payouts <> m.payouts_held);
end $$;

-- Stables set up for payments, for admins: whether they can be paid, what's held, and the balance as amounts only.
create or replace function public.billing_admin_stables(p_search text, p_limit integer) returns jsonb
language sql stable security definer set search_path = '' as $$
  with cur as (select s.mode = 'test' as t from public.billing_settings s where s.id),
  pick as (select m.*, st.name from public.billing_merchants m join public.member_stables st on st.id = m.stable_id
            where coalesce(btrim(p_search), '') = '' or strpos(lower(st.name), lower(btrim(p_search))) > 0
            order by (m.payments_paused or m.payouts_held) desc, lower(st.name), m.stable_id
            limit least(greatest(coalesce(p_limit, 50), 1), 100))
  select coalesce(jsonb_agg(jsonb_build_object('id', k.stable_id, 'name', k.name, 'status', k.status,
      'canTakePayments', k.status = 'active' and k.charges_enabled and k.test = (select t from cur), 'payoutsOn', k.payouts_enabled,
      'paymentsPaused', k.payments_paused, 'payoutsHeld', k.payouts_held, 'note', k.hold_note, 'since', k.hold_at,
      'available', b.available, 'pending', b.pending)
      order by (k.payments_paused or k.payouts_held) desc, lower(k.name), k.stable_id), '[]')
  from pick k cross join lateral (
    select coalesce(sum(x.amount_cents) filter (where x.ready_at <= now()), 0) as available,
           coalesce(sum(x.amount_cents) filter (where x.ready_at > now()), 0) as pending
      from public.billing_stable_money(k.stable_id, (select t from cur)) x) b
$$;

-- A stable's issued invoices for its export (accountant, QuickBooks), by issue date. Newest first, up to 10,000.
create or replace function public.billing_invoices_export(p_stable uuid, p_from date, p_to date) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(public.billing_invoice_json(i, false) order by i.created_at desc, i.id), '[]')
  from public.billing_invoices i
  where i.id in (select x.id from public.billing_invoices x
     where x.stable_id = p_stable and x.status <> 'draft'
       and (p_from is null or (x.issued_at at time zone 'UTC')::date >= p_from)
       and (p_to is null or (x.issued_at at time zone 'UTC')::date <= p_to)
     order by x.created_at desc, x.id limit 10000)
$$;

-- ======================================================================================================
-- 7. Going live ends featured days bought with test money (with the rest of what billing_set_mode ends)
-- ======================================================================================================
create or replace function public.billing_test_features_end() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform public.billing_feature_take_back(i.id) from public.billing_invoices i
   where i.kind = 'purchase' and i.status = 'paid'
     and exists (select 1 from public.billing_payments p where p.invoice_id = i.id and p.test and p.status = 'succeeded');
  return null;
end $$;
drop trigger if exists billing_settings_went_live on public.billing_settings;
create trigger billing_settings_went_live after update of mode on public.billing_settings
  for each row when (old.mode = 'test' and new.mode = 'live') execute function public.billing_test_features_end();

-- ======================================================================================================
-- Functions are for the API's service role only.
-- ======================================================================================================

do $$
declare f record;
begin
  for f in select p.oid::regprocedure as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and p.proname = any(array['billing_payment_json', 'billing_charge_json', 'billing_pay_start', 'billing_pay_finish',
              'billing_after_paid', 'billing_balance', 'billing_payout_start', 'billing_refund_start',
              'billing_dispute_update', 'billing_sub_resume', 'billing_cycle', 'billing_collect_claim',
              'billing_by_token', 'billing_admin_summary', 'billing_method_public', 'billing_stable_money',
              'billing_buying_blocked', 'billing_buying_blocks', 'billing_buying_clear', 'billing_feature_take_back',
              'billing_disputed_sale', 'billing_available_claim', 'billing_payment_available', 'billing_pause',
              'billing_stable_hold', 'billing_admin_stables', 'billing_invoices_export', 'billing_test_features_end']) loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    execute format('grant execute on function %s to service_role', f.sig);
  end loop;
end $$;

notify pgrst, 'reload schema';
commit;
