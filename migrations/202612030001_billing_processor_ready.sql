-- LOCAL until a release is approved. Apply after 202612020001_stable_ownership.sql, BEFORE the backend that uses it
-- (the API calls the new billing_pay_start signature). Runs once, in one transaction. Removes no data.
--
-- Stayblz Billing, ready for a real payment processor (2026-12-03). Nothing here connects one: it makes every
-- money path processor-neutral and safe for the day one is plugged in (guide: docs/billing-processor-handoff.md).
--
--  1. Every payment, refund, payout, saved card and stable account says WHICH processor and WHICH mode it belongs to.
--     billing_pay_start refuses a payment whose processor mode doesn't match billing's mode, a saved card from another
--     processor or mode, and a stable whose payment account isn't ready (the "interlock").
--  2. Test money never becomes real money: a stable's balance and payouts only count ledger rows of the current mode.
--     Going live (billing_set_mode) ends test plans, removes test cards, stops autopay on them, closes Stayblz's own
--     unpaid test invoices and asks every stable to set up payments again with the real processor. Going back to test
--     is refused once real money has moved.
--  3. Payments can wait for the payer's bank check (3-D Secure): status stays "pending" (so the one-payment-in-flight
--     guard holds), needs_action = true, and the payer finishes it or the sweep gives up after 30 minutes.
--  4. The processor's webhooks are recorded once (billing_provider_events) and handled by idempotent functions:
--     disputes / chargebacks (billing_disputes + ledger), refunds that finish or fail later, payouts that fail later,
--     a stable's processor account becoming able (or unable) to take payments.
--  5. Processor customers per account (billing_provider_customers), stable processor accounts (billing_merchants
--     .account_ref, charges_enabled, payouts_enabled, requirements).
--
-- RLS on, no browser grants, functions for the service role only (same as 202611210002_billing.sql).

begin;

-- ======================================================================================================
-- 1. Processor and mode on every row
-- ======================================================================================================
alter table public.billing_methods drop constraint if exists billing_methods_provider_check;
alter table public.billing_methods add constraint billing_methods_provider_check check (provider ~ '^[a-z][a-z0-9_]{1,30}$');

-- A processor's customer for an account (test and live customers are different objects at the processor).
create table public.billing_provider_customers (
  account_id uuid not null references public.accounts(id) on delete cascade,
  provider text not null check (provider ~ '^[a-z][a-z0-9_]{1,30}$'),
  test boolean not null,
  ref text not null check (length(ref) between 3 and 200),
  created_at timestamptz not null default now(),
  primary key (account_id, provider, test)
);

-- A stable's account at the processor (e.g. a connected account). Test-processor stables are ready at once.
alter table public.billing_merchants drop constraint if exists billing_merchants_status_check;
alter table public.billing_merchants add constraint billing_merchants_status_check check (status in ('active', 'restricted', 'pending'));
alter table public.billing_merchants
  add column if not exists account_ref text check (account_ref is null or length(account_ref) between 3 and 200),
  add column if not exists charges_enabled boolean not null default true,
  add column if not exists payouts_enabled boolean not null default true,
  -- What the processor still needs from the stable (plain words, shown to the owner), e.g. ["Add a bank account"].
  add column if not exists requirements text[] not null default '{}' check (cardinality(requirements) <= 20),
  add column if not exists status_checked_at timestamptz;
create unique index if not exists billing_merchants_account_ref on public.billing_merchants (provider, account_ref)
  where account_ref is not null;

-- Payments waiting for the payer's bank check (3-D Secure, bank verification).
alter table public.billing_payments add column if not exists needs_action boolean not null default false;
create index if not exists billing_payments_provider_ref on public.billing_payments (provider, provider_ref)
  where provider_ref is not null;

alter table public.billing_refunds
  add column if not exists provider text not null default 'test',
  -- Pending refunds: don't ask the processor again before this.
  add column if not exists check_after timestamptz;
create index if not exists billing_refunds_provider_ref on public.billing_refunds (provider, provider_ref)
  where provider_ref is not null;
create index if not exists billing_refunds_pending on public.billing_refunds (created_at) where status = 'pending';

alter table public.billing_payouts add column if not exists provider text not null default 'test';
create index if not exists billing_payouts_provider_ref on public.billing_payouts (provider, provider_ref)
  where provider_ref is not null;

-- New ledger entries: disputes (chargebacks), their fee and reversal, refunds that failed after succeeding.
alter table public.billing_ledger drop constraint if exists billing_ledger_entry_check;
alter table public.billing_ledger add constraint billing_ledger_entry_check check (entry in ('payment', 'fee', 'fee_income',
  'sale', 'refund', 'payout', 'payout_reversal', 'adjustment', 'dispute', 'dispute_fee', 'dispute_reversal', 'refund_reversal'));
alter table public.billing_ledger add column if not exists dispute_id uuid;

alter table public.billing_subscriptions drop constraint if exists billing_subscriptions_cancel_reason_check;
alter table public.billing_subscriptions add constraint billing_subscriptions_cancel_reason_check
  check (cancel_reason in ('requested', 'payment_failed', 'replaced', 'admin', 'incomplete', 'test_mode_ended'));

-- ======================================================================================================
-- 2. Disputes (chargebacks) and webhook events
-- ======================================================================================================
create table public.billing_disputes (
  id uuid primary key default gen_random_uuid(),
  payment_id uuid not null references public.billing_payments(id),
  invoice_id uuid not null,
  stable_id uuid,
  provider text not null check (provider ~ '^[a-z][a-z0-9_]{1,30}$'),
  provider_ref text not null check (length(provider_ref) between 3 and 200),
  -- needs_response / under_review = open; won / lost / closed = finished (closed: an inquiry that ended without a chargeback).
  status text not null check (status in ('needs_response', 'under_review', 'won', 'lost', 'closed')),
  reason text not null default '' check (length(reason) <= 60),
  amount_cents bigint not null check (amount_cents > 0),
  fee_cents bigint not null default 0 check (fee_cents >= 0),
  respond_by timestamptz,
  -- Has the processor taken the money back from us yet / given it back?
  funds_withdrawn boolean not null default false,
  funds_returned boolean not null default false,
  test boolean not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  closed_at timestamptz,
  unique (provider, provider_ref)
);
create index billing_disputes_payment on public.billing_disputes (payment_id);
create index billing_disputes_open on public.billing_disputes (stable_id, created_at desc) where status in ('needs_response', 'under_review');

-- Each processor webhook event is handled once. Only what's needed to trace it is kept (no payloads: they can
-- carry personal details).
create table public.billing_provider_events (
  provider text not null check (provider ~ '^[a-z][a-z0-9_]{1,30}$'),
  event_id text not null check (length(event_id) between 3 and 200),
  type text not null check (length(type) between 1 and 80),
  test boolean not null,
  object_ref text check (object_ref is null or length(object_ref) <= 200),
  status text not null default 'received' check (status in ('received', 'processing', 'processed', 'ignored', 'failed')),
  attempts integer not null default 0,
  lease_until timestamptz,
  note text not null default '' check (length(note) <= 300),
  received_at timestamptz not null default now(),
  processed_at timestamptz,
  primary key (provider, event_id)
);
create index billing_provider_events_recent on public.billing_provider_events (received_at desc);

do $$
declare t text;
begin
  foreach t in array array['billing_provider_customers', 'billing_disputes', 'billing_provider_events'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
  end loop;
end $$;

-- ======================================================================================================
-- 3. JSON shapes
-- ======================================================================================================
-- Invoices: same as 202612020001_stable_ownership.sql, with a real `test` flag.
create or replace function public.billing_invoice_json(i public.billing_invoices, p_lines boolean default true) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'id', i.id, 'number', i.number, 'issuer', i.issuer, 'kind', i.kind, 'status', i.status,
    'stableId', i.stable_id,
    'stableName', public.billing_stable_name(i.stable_id),
    'from', case when i.issuer = 'stable' then coalesce(
                   (select jsonb_build_object('name', m.legal_name, 'email', m.email, 'phone', m.phone)
                      from public.billing_merchants m where m.stable_id = i.stable_id),
                   (select d.bill_from from public.deleted_stables d where d.id = i.stable_id))
                 else jsonb_build_object('name', 'Stayblz', 'email', '', 'phone', '') end,
    'billTo', i.bill_to, 'clientId', i.client_id, 'accountId', i.account_id,
    'subscriptionId', i.subscription_id, 'catalogId', i.catalog_id, 'target', i.target,
    'currency', i.currency, 'subtotal', i.subtotal_cents, 'discount', i.discount_cents, 'couponCode', i.coupon_code,
    'taxRateBps', i.tax_rate_bps, 'tax', i.tax_cents, 'total', i.total_cents,
    'paid', i.amount_paid_cents, 'refunded', i.amount_refunded_cents,
    'due', case when i.status = 'open' then greatest(i.total_cents - i.amount_paid_cents, 0) else 0 end,
    'allowCard', i.allow_card, 'allowBank', i.allow_bank, 'memo', i.memo,
    'dueOn', i.due_on, 'issuedAt', i.issued_at, 'paidAt', i.paid_at, 'voidedAt', i.voided_at,
    'periodStart', i.period_start, 'periodEnd', i.period_end,
    'autoCollect', i.auto_collect, 'attempts', i.attempts, 'nextAttemptAt', i.next_attempt_at,
    'inFlight', exists (select 1 from public.billing_payments p where p.invoice_id = i.id and p.status in ('pending', 'processing')),
    -- Paid with test money (or, before any money came in, made while billing is in test mode). Was always true.
    -- Only payments that went through count: a failed test attempt doesn't make a real receipt "test".
    'test', coalesce((select bool_or(p.test) from public.billing_payments p
                       where p.invoice_id = i.id and p.channel <> 'offline' and p.status = 'succeeded'),
                     (select s.mode = 'test' from public.billing_settings s where s.id)),
    'createdAt', i.created_at, 'updatedAt', i.updated_at,
    'lines', case when p_lines then coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', l.id, 'category', l.category, 'description', l.description, 'quantity', l.quantity, 'unit', l.unit_cents,
        'shareBps', l.share_bps, 'taxable', l.taxable, 'amount', l.amount_cents, 'horseId', l.horse_id,
        'horseName', l.horse_name, 'serviceOn', l.service_on, 'chargeId', l.charge_id) order by l.position)
      from public.billing_invoice_lines l where l.invoice_id = i.id), '[]') end)
$$;

create or replace function public.billing_payment_json(p public.billing_payments) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'id', p.id, 'invoiceId', p.invoice_id, 'stableId', p.stable_id, 'channel', p.channel,
    'method', p.method - 'ref', 'offlineKind', p.offline_kind, 'reference', p.reference,
    'amount', p.amount_cents, 'fee', p.fee_cents, 'net', p.amount_cents - p.fee_cents, 'refunded', p.amount_refunded_cents,
    'status', p.status, 'failureCode', p.failure_code, 'failureMessage', p.failure_message, 'test', p.test, 'auto', p.auto,
    'createdAt', p.created_at, 'finishedAt', p.finished_at, 'settlesAt', p.settles_at,
    'needsAction', p.needs_action and p.status = 'pending',
    'dispute', (select jsonb_build_object('status', d.status, 'amount', d.amount_cents, 'fee', d.fee_cents,
                  'reason', d.reason, 'respondBy', d.respond_by)
                from public.billing_disputes d where d.payment_id = p.id order by d.created_at desc limit 1))
$$;

-- Everything the API needs to ask the processor for this payment (never sent to a browser: it holds the method ref).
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
    'customerRef', case when p.method_id is null then null else
      (select c.ref from public.billing_provider_customers c
        where c.account_id = p.account_id and c.provider = p.provider and c.test = p.test) end,
    'merchantRef', (select m.account_ref from public.billing_merchants m where m.stable_id = p.stable_id),
    'statementName', (select m.statement_name from public.billing_merchants m where m.stable_id = p.stable_id),
    'invoiceNumber', (select i.number from public.billing_invoices i where i.id = p.invoice_id),
    'issuer', (select i.issuer from public.billing_invoices i where i.id = p.invoice_id))
$$;

-- ======================================================================================================
-- 4. Payments: start (with the interlock) and finish (with "waiting for the bank check")
-- ======================================================================================================

-- p_provider / p_test: the processor the API will call and whether it moves real money (test = false).
-- p_amount null = the full amount due (online payments always pay in full; offline can record part of it).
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
    if pay.invoice_id <> p_invoice then raise exception 'idempotency_conflict'; end if;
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
    -- The interlock: the processor's mode must be billing's mode. Test money never counts in live mode and a
    -- real card is never charged while billing says "test".
    if p_provider is null or p_provider !~ '^[a-z][a-z0-9_]{1,30}$' or p_test is null or p_test <> (s.mode = 'test') then
      raise exception 'billing_mode_mismatch';
    end if;
    if p_method_id is not null then
      select * into bm from public.billing_methods where id = p_method_id;
      if not found or bm.status <> 'active' or bm.account_id is distinct from p_payer then raise exception 'method_not_found'; end if;
      if bm.provider <> p_provider or bm.test <> p_test then raise exception 'method_other_processor'; end if;
    end if;
    if inv.issuer = 'stable' then
      select * into m from public.billing_merchants where stable_id = inv.stable_id;
      if not found or m.status <> 'active' or not m.charges_enabled or m.provider <> p_provider or m.test <> p_test then
        raise exception 'stable_cannot_take_payments';
      end if;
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

-- The old signature (11 arguments) stays for the minutes between applying this migration and deploying the backend
-- that sends p_provider/p_test: the old backend only ever used the test processor. Drop it in a later release.
create or replace function public.billing_pay_start(p_invoice uuid, p_payer uuid, p_channel text, p_method_id uuid,
  p_method jsonb, p_amount bigint, p_key text, p_actor uuid, p_auto boolean, p_offline_kind text, p_reference text)
returns jsonb
language sql security definer set search_path = '' as $$
  select public.billing_pay_start(p_invoice, p_payer, p_channel, p_method_id, p_method, p_amount, p_key, p_actor, p_auto,
    p_offline_kind, p_reference, 'test', true)
$$;

-- p_status: succeeded | processing | failed | requires_action (the payer's bank wants a check; stays pending).
create or replace function public.billing_pay_finish(p_payment uuid, p_status text, p_ref text, p_code text, p_message text,
  p_settles_at timestamptz) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare pay public.billing_payments; inv public.billing_invoices; s public.billing_settings; avail timestamptz; fully boolean := false;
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
    update public.billing_payments set status = 'failed', needs_action = false, provider_ref = coalesce(p_ref, provider_ref),
      failure_code = left(coalesce(p_code, 'processing_error'), 60), failure_message = left(p_message, 300), finished_at = now()
      where id = p_payment returning * into pay;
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

-- Payments stuck in "pending" (the API stopped between the processor and finish, or the payer never finished the
-- bank check): the sweep asks the processor again. settles_at doubles as "don't look again before".
create or replace function public.billing_stale_claim(p_limit integer) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare out jsonb := '[]'; p public.billing_payments;
begin
  for p in select * from public.billing_payments
            where status = 'pending' and channel <> 'offline' and created_at < now() - interval '2 minutes'
              and (settles_at is null or settles_at < now())
            order by created_at limit least(greatest(coalesce(p_limit, 20), 1), 100) for update skip locked loop
    update public.billing_payments set settles_at = now() + interval '2 minutes' where id = p.id;
    -- 'method' too: the backend before this release reads method.ref (for the minutes between this SQL and its deploy).
    out := out || jsonb_build_array(public.billing_charge_json(p) || jsonb_build_object('id', p.id, 'method', p.method));
  end loop;
  return out;
end $$;

-- Bank payments whose clearing time has come. The processor's webhook is the main way they finish; this is the
-- backup. Real transfers take days, so live ones are asked about every 30 minutes, test ones every 2.
create or replace function public.billing_settle_claim(p_limit integer) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare out jsonb := '[]'; p public.billing_payments;
begin
  for p in select * from public.billing_payments where status = 'processing' and settles_at <= now()
            order by settles_at limit least(greatest(coalesce(p_limit, 20), 1), 100) for update skip locked loop
    update public.billing_payments set settles_at = now() + case when p.test then interval '2 minutes' else interval '30 minutes' end
     where id = p.id;
    out := out || jsonb_build_array(jsonb_build_object('id', p.id, 'providerRef', p.provider_ref, 'provider', p.provider,
      'test', p.test, 'auto', p.auto, 'invoiceId', p.invoice_id));
  end loop;
  return out;
end $$;

-- A payment and its invoice as they are now (read only).
create or replace function public.billing_payment_result(p_payment uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('payment', public.billing_payment_json(p), 'invoice', public.billing_invoice_json(i, false),
    'paid', i.status = 'paid')
  from public.billing_payments p join public.billing_invoices i on i.id = p.invoice_id where p.id = p_payment
$$;

-- A payment the payer can check on (needs the processor's reference): for the "I've finished the bank check" step.
create or replace function public.billing_payment_charge(p_payment uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select public.billing_charge_json(p) || jsonb_build_object('status', p.status)
  from public.billing_payments p where p.id = p_payment
$$;

-- ======================================================================================================
-- 5. Balance and payouts count only the current mode's money
-- ======================================================================================================
create or replace function public.billing_balance(p_stable uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'available', coalesce(sum(l.amount_cents) filter (where l.available_at <= now()), 0),
    'pending', coalesce(sum(l.amount_cents) filter (where l.available_at > now()), 0),
    'gross', coalesce(sum(l.amount_cents) filter (where l.entry = 'payment'), 0),
    'fees', -coalesce(sum(l.amount_cents) filter (where l.entry = 'fee'), 0),
    'refunds', -coalesce(sum(l.amount_cents) filter (where l.entry in ('refund', 'refund_reversal')), 0),
    'disputes', -coalesce(sum(l.amount_cents) filter (where l.entry in ('dispute', 'dispute_fee', 'dispute_reversal')), 0),
    'paidOut', -coalesce(sum(l.amount_cents) filter (where l.entry in ('payout', 'payout_reversal')), 0),
    'test', (select s.mode = 'test' from public.billing_settings s where s.id))
  from public.billing_ledger l
  where l.holder = 'stable' and l.stable_id = p_stable
    and l.test = (select s.mode = 'test' from public.billing_settings s where s.id)
$$;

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
  -- A known payout bank (typed in for the test processor, or reported by the processor's onboarding) and somewhere
  -- to send it from. Handing a stable over clears both (see billing_owner_changed).
  if not (m.payout ? 'last4') or (m.payout_ref is null and m.account_ref is null) then raise exception 'no_payout_account'; end if;
  select coalesce(sum(amount_cents), 0) into avail from public.billing_ledger
   where holder = 'stable' and stable_id = p_stable and available_at <= now() and test = m.test;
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

-- A payout's later news from the processor (webhook): paid, or failed (even after it was reported as sent: banks can
-- return a payout days later). A failure puts the money back on the stable's balance, once.
create or replace function public.billing_payout_update(p_provider text, p_ref text, p_status text, p_message text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare p public.billing_payouts;
begin
  if p_status not in ('paid', 'failed') then raise exception 'invalid_status'; end if;
  select * into p from public.billing_payouts where provider = p_provider and provider_ref = p_ref for update;
  if not found then return jsonb_build_object('skipped', 'unknown_payout'); end if;
  if p.status = 'pending' then
    return public.billing_payout_finish(p.id, p_status = 'paid', p_ref, p_message, null);
  end if;
  if p.status = 'paid' and p_status = 'failed' then
    update public.billing_payouts set status = 'failed', failure_message = left(coalesce(p_message, 'The bank returned the payout.'), 300),
      finished_at = now() where id = p.id returning * into p;
    insert into public.billing_ledger (holder, stable_id, entry, amount_cents, payout_id, test)
      values ('stable', p.stable_id, 'payout_reversal', p.amount_cents, p.id, p.test);
    perform public.billing_event(null, null, p.stable_id, null, null, 'payout.returned', jsonb_build_object('amount', p.amount_cents));
    return jsonb_build_object('payout', to_jsonb(p), 'returned', true);
  end if;
  return jsonb_build_object('payout', to_jsonb(p), 'already', true);
end $$;

-- ======================================================================================================
-- 6. Refunds: processor on every row, "accepted, finishing later", late failures, refused on disputed payments
-- ======================================================================================================
create or replace function public.billing_refund_start(p_payment uuid, p_stable uuid, p_amount bigint, p_reason text, p_note text,
  p_key text, p_actor uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare pay public.billing_payments; r public.billing_refunds; pending bigint; amt bigint;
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
  insert into public.billing_refunds (payment_id, invoice_id, stable_id, amount_cents, reason, note, status, idempotency_key,
    created_by, provider)
  values (pay.id, pay.invoice_id, pay.stable_id, amt, p_reason, left(coalesce(p_note, ''), 300), 'pending', p_key, p_actor, pay.provider)
  returning * into r;
  return jsonb_build_object('refund', to_jsonb(r), 'replayed', false, 'channel', pay.channel, 'paymentRef', pay.provider_ref,
    'offline', pay.channel = 'offline', 'provider', pay.provider, 'test', pay.test,
    'merchantRef', (select m.account_ref from public.billing_merchants m where m.stable_id = pay.stable_id));
end $$;

-- The processor accepted the refund but finishes it later (bank refunds take days): remember its reference.
create or replace function public.billing_refund_pending(p_refund uuid, p_ref text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare r public.billing_refunds;
begin
  update public.billing_refunds set provider_ref = coalesce(p_ref, provider_ref), check_after = now() + interval '10 minutes'
   where id = p_refund and status = 'pending' returning * into r;
  if not found then select * into r from public.billing_refunds where id = p_refund; end if;
  return jsonb_build_object('refund', to_jsonb(r));
end $$;

-- A refund's later news (webhook or sweep). Pending → finish. Succeeded then failed (the card was closed, the bank
-- refused it) → the money comes back to the stable / Stayblz, the payment and invoice show it as not refunded, once.
create or replace function public.billing_refund_update(p_provider text, p_ref text, p_ok boolean, p_message text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare r public.billing_refunds; pay public.billing_payments;
begin
  select * into r from public.billing_refunds where provider = p_provider and provider_ref = p_ref for update;
  if not found then return jsonb_build_object('skipped', 'unknown_refund'); end if;
  if r.status = 'pending' then
    return public.billing_refund_finish(r.id, p_ok, p_ref, p_message);
  end if;
  if r.status = 'succeeded' and not p_ok then
    select * into pay from public.billing_payments where id = r.payment_id for update;
    update public.billing_payments set amount_refunded_cents = greatest(0, amount_refunded_cents - r.amount_cents) where id = pay.id;
    update public.billing_invoices set amount_refunded_cents = greatest(0, amount_refunded_cents - r.amount_cents), updated_at = now()
     where id = r.invoice_id;
    update public.billing_refunds set status = 'failed', failure_message = left(coalesce(p_message, 'The refund was returned.'), 300),
      finished_at = now() where id = r.id returning * into r;
    if pay.channel <> 'offline' then
      if pay.stable_id is not null then
        insert into public.billing_ledger (holder, stable_id, entry, amount_cents, invoice_id, payment_id, refund_id, test)
          values ('stable', pay.stable_id, 'refund_reversal', r.amount_cents, r.invoice_id, pay.id, r.id, pay.test);
      else
        insert into public.billing_ledger (holder, entry, amount_cents, invoice_id, payment_id, refund_id, test)
          values ('platform', 'refund_reversal', r.amount_cents, r.invoice_id, pay.id, r.id, pay.test);
      end if;
    end if;
    perform public.billing_event(null, pay.account_id, pay.stable_id, r.invoice_id, pay.id, 'refund.returned',
      jsonb_build_object('amount', r.amount_cents));
    return jsonb_build_object('refund', to_jsonb(r), 'returned', true, 'stableId', pay.stable_id, 'accountId', pay.account_id,
      'invoiceId', r.invoice_id);
  end if;
  return jsonb_build_object('refund', to_jsonb(r), 'already', true);
end $$;

-- Refunds still pending after 10 minutes: ask the processor (or, if it never answered, send the same request again).
create or replace function public.billing_refund_stale_claim(p_limit integer) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare out jsonb := '[]'; r public.billing_refunds; pay public.billing_payments;
begin
  for r in select * from public.billing_refunds
            where status = 'pending' and provider <> 'offline' and created_at < now() - interval '10 minutes'
              and (check_after is null or check_after < now())
            order by created_at limit least(greatest(coalesce(p_limit, 20), 1), 100) for update skip locked loop
    update public.billing_refunds set check_after = now() + interval '10 minutes' where id = r.id;
    select * into pay from public.billing_payments where id = r.payment_id;
    out := out || jsonb_build_array(jsonb_build_object('id', r.id, 'provider', r.provider, 'providerRef', r.provider_ref,
      'amount', r.amount_cents, 'paymentRef', pay.provider_ref, 'test', pay.test, 'stableId', pay.stable_id,
      'merchantRef', (select m.account_ref from public.billing_merchants m where m.stable_id = pay.stable_id)));
  end loop;
  return out;
end $$;

-- ======================================================================================================
-- 7. Disputes (chargebacks)
-- ======================================================================================================
-- One function for every dispute event, safe to call again with the same facts. The money leaves the stable's
-- balance (or Stayblz's, for its own sales) once when the processor takes it, with the processor's dispute fee,
-- and comes back once if the dispute is won (the fee only if the processor returns it).
-- Who bears the dispute fee on a stable's payment: the stable (like a card processor charges a merchant).
create or replace function public.billing_dispute_update(p_provider text, p_payment_ref text, p_dispute_ref text, p_status text,
  p_reason text, p_amount bigint, p_fee bigint, p_respond_by timestamptz, p_funds_withdrawn boolean, p_funds_returned boolean,
  p_fee_returned boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare pay public.billing_payments; d public.billing_disputes; fresh boolean := false; withdrew boolean := false;
  returned boolean := false; holder_stable uuid;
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
      if d.fee_cents > 0 then
        insert into public.billing_ledger (holder, stable_id, entry, amount_cents, invoice_id, payment_id, dispute_id, test)
          values ('stable', holder_stable, 'dispute_fee', -d.fee_cents, pay.invoice_id, pay.id, d.id, pay.test);
      end if;
    else
      insert into public.billing_ledger (holder, entry, amount_cents, invoice_id, payment_id, dispute_id, test)
        values ('platform', 'dispute', -(d.amount_cents + d.fee_cents), pay.invoice_id, pay.id, d.id, pay.test);
    end if;
    update public.billing_disputes set funds_withdrawn = true where id = d.id returning * into d;
    withdrew := true;
  end if;
  if coalesce(p_funds_returned, false) and d.funds_withdrawn and not d.funds_returned then
    if holder_stable is not null then
      insert into public.billing_ledger (holder, stable_id, entry, amount_cents, invoice_id, payment_id, dispute_id, test)
        values ('stable', holder_stable, 'dispute_reversal',
          d.amount_cents + case when coalesce(p_fee_returned, false) then d.fee_cents else 0 end, pay.invoice_id, pay.id, d.id, pay.test);
    else
      insert into public.billing_ledger (holder, entry, amount_cents, invoice_id, payment_id, dispute_id, test)
        values ('platform', 'dispute_reversal',
          d.amount_cents + case when coalesce(p_fee_returned, false) then d.fee_cents else 0 end, pay.invoice_id, pay.id, d.id, pay.test);
    end if;
    update public.billing_disputes set funds_returned = true where id = d.id returning * into d;
    returned := true;
  end if;
  if d.status in ('won', 'lost', 'closed') and d.closed_at is null then
    update public.billing_disputes set closed_at = now() where id = d.id returning * into d;
  end if;
  perform public.billing_event(null, pay.account_id, pay.stable_id, pay.invoice_id, pay.id, 'dispute.' || d.status,
    jsonb_build_object('amount', d.amount_cents, 'fee', d.fee_cents, 'reason', d.reason, 'withdrawn', withdrew, 'returned', returned));
  return jsonb_build_object('dispute', jsonb_build_object('id', d.id, 'status', d.status, 'amount', d.amount_cents, 'fee', d.fee_cents,
      'reason', d.reason, 'respondBy', d.respond_by),
    'opened', fresh, 'withdrawn', withdrew, 'returned', returned, 'stableId', pay.stable_id, 'accountId', pay.account_id,
    'invoiceId', pay.invoice_id, 'invoiceNumber', (select i.number from public.billing_invoices i where i.id = pay.invoice_id));
end $$;

-- ======================================================================================================
-- 8. Stables' processor accounts, processor customers, webhook events
-- ======================================================================================================
-- The processor's news about a stable's account: can it take payments / receive payouts, what's still missing.
create or replace function public.billing_merchant_status(p_provider text, p_account_ref text, p_charges boolean, p_payouts boolean,
  p_requirements text[], p_payout jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare m public.billing_merchants; was boolean;
begin
  select * into m from public.billing_merchants where provider = p_provider and account_ref = p_account_ref for update;
  if not found then return jsonb_build_object('skipped', 'unknown_account'); end if;
  was := m.charges_enabled;
  update public.billing_merchants set
    charges_enabled = coalesce(p_charges, false),
    payouts_enabled = coalesce(p_payouts, false),
    requirements = coalesce((select array_agg(left(x, 200)) from unnest(p_requirements[1:20]) x), '{}'),
    payout = case when jsonb_typeof(p_payout) = 'object' then p_payout else payout end,
    status = case when coalesce(p_charges, false) then 'active' when status = 'pending' then 'pending' else 'restricted' end,
    status_checked_at = now(), updated_at = now()
  where stable_id = m.stable_id returning * into m;
  perform public.billing_event(null, null, m.stable_id, null, null, 'merchant.status',
    jsonb_build_object('charges', m.charges_enabled, 'payouts', m.payouts_enabled, 'status', m.status));
  return jsonb_build_object('stableId', m.stable_id, 'status', m.status, 'chargesEnabled', m.charges_enabled,
    'payoutsEnabled', m.payouts_enabled, 'changed', was is distinct from m.charges_enabled);
end $$;

-- Saves a processor customer once; two at the same time keep the first (the other is unused at the processor).
create or replace function public.billing_customer_save(p_account uuid, p_provider text, p_test boolean, p_ref text) returns text
language plpgsql security definer set search_path = '' as $$
declare out text;
begin
  insert into public.billing_provider_customers (account_id, provider, test, ref) values (p_account, p_provider, p_test, p_ref)
    on conflict (account_id, provider, test) do nothing;
  select ref into out from public.billing_provider_customers where account_id = p_account and provider = p_provider and test = p_test;
  return out;
end $$;

-- Claims a webhook event for handling. go = false: already handled (or being handled right now by another delivery).
create or replace function public.billing_provider_event_claim(p_provider text, p_event text, p_type text, p_test boolean,
  p_ref text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare e public.billing_provider_events;
begin
  insert into public.billing_provider_events (provider, event_id, type, test, object_ref)
    values (p_provider, p_event, left(p_type, 80), p_test, left(p_ref, 200))
    on conflict (provider, event_id) do nothing;
  select * into e from public.billing_provider_events where provider = p_provider and event_id = p_event for update;
  if e.status in ('processed', 'ignored') or (e.status = 'processing' and e.lease_until > now()) then
    return jsonb_build_object('go', false, 'status', e.status);
  end if;
  update public.billing_provider_events set status = 'processing', attempts = attempts + 1, lease_until = now() + interval '2 minutes'
   where provider = p_provider and event_id = p_event;
  return jsonb_build_object('go', true, 'status', 'processing');
end $$;

create or replace function public.billing_provider_event_done(p_provider text, p_event text, p_status text, p_note text) returns void
language sql security definer set search_path = '' as $$
  update public.billing_provider_events set status = case when p_status in ('processed', 'ignored', 'failed') then p_status else 'failed' end,
    note = left(coalesce(p_note, ''), 300), processed_at = now(), lease_until = null
  where provider = p_provider and event_id = p_event
$$;

-- ======================================================================================================
-- 9. Switching between test and live (superadmin, Billing admin → Fees & settings)
-- ======================================================================================================
-- Going live: everything made with the test processor stops counting. Test plans end (no alert: they were never
-- paid with real money), test cards/banks are removed, autopay on them stops, Stayblz's own unpaid test invoices are
-- voided, and every stable is asked to set up payments again with the real processor (its business details,
-- invoice numbers, clients and invoices stay; sent stable invoices stay open and can be paid once it's set up, or
-- recorded as cash/cheque). Test rows stay in the tables, marked test = true, for the record.
-- Back to test: refused once real money has moved (live payments or payouts exist).
create or replace function public.billing_set_mode(p_mode text, p_provider text, p_actor uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare s public.billing_settings; n_subs integer := 0; n_methods integer := 0; n_invoices integer := 0; n_merchants integer := 0;
  n_autopay integer := 0;
begin
  if p_mode not in ('test', 'live') then raise exception 'invalid_input'; end if;
  select * into s from public.billing_settings where id for update;
  if s.mode = p_mode then return jsonb_build_object('mode', s.mode, 'changed', false); end if;
  if p_mode = 'test' then
    if exists (select 1 from public.billing_payments where not test and channel <> 'offline')
       or exists (select 1 from public.billing_payouts where not test) then
      raise exception 'live_money_exists';
    end if;
    update public.billing_settings set mode = 'test', updated_at = now(), updated_by = p_actor where id;
    perform public.billing_event(p_actor, null, null, null, null, 'billing.mode_test', '{}');
    return jsonb_build_object('mode', 'test', 'changed', true);
  end if;
  if p_provider is null or p_provider !~ '^[a-z][a-z0-9_]{1,30}$' or p_provider = 'test' then raise exception 'no_live_provider'; end if;
  -- Nothing may be half-way when the switch flips.
  if exists (select 1 from public.billing_payments where status in ('pending', 'processing') and channel <> 'offline')
     or exists (select 1 from public.billing_refunds where status = 'pending')
     or exists (select 1 from public.billing_payouts where status = 'pending') then
    raise exception 'money_in_flight';
  end if;
  with x as (update public.billing_subscriptions set status = 'canceled', canceled_at = now(), ended_at = now(),
               cancel_reason = 'test_mode_ended', cancel_at_period_end = false, updated_at = now()
             where status in ('incomplete', 'trialing', 'active', 'past_due') returning 1)
  select count(*) into n_subs from x;
  with x as (update public.billing_invoices set status = 'void', voided_at = now(), auto_collect = false, next_attempt_at = null,
               pay_token = null, lock_until = null, updated_at = now()
             where issuer = 'stayblz' and status = 'open' returning 1)
  select count(*) into n_invoices from x;
  update public.billing_invoices set auto_collect = false, next_attempt_at = null, attempts = 0, updated_at = now()
   where issuer = 'stable' and status = 'open' and auto_collect;
  with x as (delete from public.billing_autopay a using public.billing_methods m where m.id = a.method_id and m.test returning 1)
  select count(*) into n_autopay from x;
  with x as (update public.billing_methods set status = 'removed', removed_at = now() where test and status = 'active' returning 1)
  select count(*) into n_methods from x;
  update public.billing_profiles p set default_method_id = null, updated_at = now()
   where default_method_id is not null and not exists (select 1 from public.billing_methods m where m.id = p.default_method_id and m.status = 'active');
  with x as (update public.billing_merchants set status = 'pending', test = false, provider = p_provider, account_ref = null,
               charges_enabled = false, payouts_enabled = false, payout_ref = null, payout = '{}', requirements = '{}',
               status_checked_at = null, updated_at = now()
             where test returning 1)
  select count(*) into n_merchants from x;
  update public.billing_settings set mode = 'live', updated_at = now(), updated_by = p_actor where id;
  perform public.billing_event(p_actor, null, null, null, null, 'billing.mode_live', jsonb_build_object('provider', p_provider,
    'plansEnded', n_subs, 'cardsRemoved', n_methods, 'invoicesVoided', n_invoices, 'autopayStopped', n_autopay,
    'stablesToSetUp', n_merchants));
  return jsonb_build_object('mode', 'live', 'changed', true, 'plansEnded', n_subs, 'cardsRemoved', n_methods,
    'invoicesVoided', n_invoices, 'autopayStopped', n_autopay, 'stablesToSetUp', n_merchants);
end $$;

-- ======================================================================================================
-- 10. Admin report: the current mode's money only
-- ======================================================================================================
create or replace function public.billing_admin_summary() returns jsonb
language sql stable security definer set search_path = '' as $$
  with cur as (select s.mode, s.mode = 'test' as t from public.billing_settings s where s.id)
  select jsonb_build_object(
    'mode', (select mode from cur),
    'sales', (select coalesce(sum(amount_cents), 0) from public.billing_ledger where holder = 'platform' and entry = 'sale' and test = (select t from cur)),
    'feeIncome', (select coalesce(sum(amount_cents), 0) from public.billing_ledger where holder = 'platform' and entry = 'fee_income' and test = (select t from cur)),
    'refunds', (select -coalesce(sum(amount_cents), 0) from public.billing_ledger where holder = 'platform' and entry in ('refund', 'refund_reversal') and test = (select t from cur)),
    'disputes', (select -coalesce(sum(amount_cents), 0) from public.billing_ledger where holder = 'platform' and entry in ('dispute', 'dispute_reversal') and test = (select t from cur)),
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
-- 10b. Sending a stable's invoice no longer waits for the processor (same function as 202611210002, one rule changed)
-- ======================================================================================================
create or replace function public.billing_invoice_send(p_stable uuid, p_invoice uuid, p_actor uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare m public.billing_merchants; inv public.billing_invoices; payer uuid; auto boolean := false; alert jsonb := null;
  n integer; num text;
begin
  select * into m from public.billing_merchants where stable_id = p_stable for update;
  -- Business details saved is enough to send a bill: whether cards/banks can pay it right now is checked when someone
  -- pays (billing_pay_start), so a stable waiting on the processor's onboarding can still bill for cash and cheques.
  if not found then raise exception 'payments_not_set_up'; end if;
  select * into inv from public.billing_invoices where id = p_invoice and stable_id = p_stable for update;
  if not found then raise exception 'invoice_not_found'; end if;
  if inv.status <> 'draft' then raise exception 'invoice_not_draft'; end if;
  if not exists (select 1 from public.billing_invoice_lines where invoice_id = inv.id) then raise exception 'empty_invoice'; end if;
  perform public.billing_invoice_recalc(inv.id);
  select * into inv from public.billing_invoices where id = inv.id;
  if inv.total_cents < 0 then raise exception 'negative_total'; end if;
  if inv.total_cents > 0 and inv.total_cents < 50 then raise exception 'amount_too_small'; end if;
  if not (inv.allow_card or inv.allow_bank) then raise exception 'no_payment_methods'; end if;
  -- The client's Stayblz account, when their email belongs to one (the bill then shows in their Billing page).
  if coalesce(inv.bill_to ->> 'email', '') <> '' then
    select a.id into payer from public.accounts a where lower(a.email) = lower(inv.bill_to ->> 'email') and a.status = 'active' limit 1;
  end if;
  if payer is not null then
    auto := exists (select 1 from public.billing_autopay a join public.billing_methods bm on bm.id = a.method_id
                     where a.account_id = payer and a.stable_id = p_stable and bm.status = 'active');
  end if;
  -- The next free number (a changed prefix never reuses one already given).
  n := m.next_number;
  loop
    num := m.invoice_prefix || '-' || lpad(n::text, 4, '0');
    exit when not exists (select 1 from public.billing_invoices where stable_id = p_stable and number = num);
    n := n + 1;
  end loop;
  update public.billing_invoices set
    number = num,
    status = case when total_cents = 0 then 'paid' else 'open' end,
    paid_at = case when total_cents = 0 then now() end,
    issued_at = now(),
    due_on = coalesce(due_on, (now() + make_interval(days => m.terms_days))::date),
    account_id = payer,
    pay_token = replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),
    allow_card = allow_card and m.accept_card,
    allow_bank = allow_bank and m.accept_bank,
    auto_collect = auto and total_cents > 0,
    updated_at = now()
  where id = inv.id returning * into inv;
  if not (inv.allow_card or inv.allow_bank) then raise exception 'no_payment_methods'; end if;
  if inv.auto_collect then
    update public.billing_invoices set next_attempt_at = greatest(inv.due_on::timestamptz, now()) where id = inv.id returning * into inv;
  end if;
  update public.billing_merchants set next_number = n + 1, updated_at = now() where stable_id = p_stable;
  update public.billing_charges set status = 'billed', billed_at = coalesce(billed_at, now()), updated_at = now()
   where id in (select charge_id from public.billing_invoice_lines where invoice_id = inv.id and charge_id is not null);
  perform public.billing_event(p_actor, payer, p_stable, inv.id, null, 'invoice.sent',
    jsonb_build_object('number', inv.number, 'total', inv.total_cents, 'autopay', inv.auto_collect));
  if payer is not null and inv.status = 'open' then
    alert := public.billing_alert(array[payer], 'New bill from ' || coalesce((select name from public.member_stables where id = p_stable), 'a stable'),
      inv.number || ' · ' || public.billing_money(inv.total_cents) || ' due ' || to_char(inv.due_on, 'Mon FMDD')
        || case when inv.auto_collect then ' (autopay is on)' else '' end,
      '/billing/invoices/' || inv.id, inv.id);
  end if;
  return jsonb_build_object('invoice', public.billing_invoice_json(inv, true) || jsonb_build_object('payToken', inv.pay_token),
    'notify', alert);
end $$;


-- ======================================================================================================
-- 11. Deleting a stable also waits for open disputes (the money may still be taken back)
-- ======================================================================================================
create or replace function public.stable_delete_blocked(p_stable uuid) returns text
language plpgsql stable security definer set search_path = '' as $$
declare balance bigint;
begin
  if exists (select 1 from public.billing_payments where stable_id = p_stable and status in ('pending', 'processing')) then
    return 'payment_in_progress';
  end if;
  if exists (select 1 from public.billing_refunds where stable_id = p_stable and status = 'pending') then
    return 'refund_in_progress';
  end if;
  if exists (select 1 from public.billing_payouts where stable_id = p_stable and status = 'pending') then
    return 'payout_in_progress';
  end if;
  if exists (select 1 from public.billing_disputes where stable_id = p_stable and status in ('needs_response', 'under_review')) then
    return 'dispute_open';
  end if;
  select (b ->> 'available')::bigint + (b ->> 'pending')::bigint into balance from public.billing_balance(p_stable) b;
  if balance < 0 or balance >= 100 then return 'balance_not_zero'; end if;
  return null;
end $$;

-- ======================================================================================================
-- 12. A new owner never inherits the old owner's processor account
-- ======================================================================================================
-- A stable's processor account (e.g. a Stripe Connect account) is tied to the person who verified it: their identity
-- and their bank. When a stable changes owner, by ANY path (hand over today, anything added later), the account is
-- detached: card/bank payments and payouts stop until the new owner finishes the processor's setup themselves
-- (Barn office → Settings → Finish setup). Business details, invoice numbers, clients, invoices and the balance stay.
create or replace function public.billing_owner_changed() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  update public.billing_merchants set account_ref = null, charges_enabled = false, payouts_enabled = false, status = 'pending',
    requirements = '{}', payout = '{}', payout_ref = null, status_checked_at = null, updated_at = now()
   where stable_id = new.id;
  if found then
    perform public.billing_event(null, null, new.id, null, null, 'merchant.owner_changed', '{}');
  end if;
  return null;
end $$;
drop trigger if exists billing_merchant_owner_changed on public.member_stables;
create trigger billing_merchant_owner_changed after update of owner_id on public.member_stables
  for each row when (old.owner_id is distinct from new.owner_id) execute function public.billing_owner_changed();

-- ======================================================================================================
-- Functions are for the API's service role only.
-- ======================================================================================================
do $$
declare f record;
begin
  for f in select p.oid::regprocedure as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and (p.proname like 'billing\_%' or p.proname = 'stable_delete_blocked') loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    execute format('grant execute on function %s to service_role', f.sig);
  end loop;
end $$;

notify pgrst, 'reload schema';
commit;
