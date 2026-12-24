-- Undo 202612290020. Restore the payment functions that 019 left in place, then drop the surcharge columns.
-- Run this before 202612290019_refund_platform_fee.down.sql. Safe to re-run: the restores replace the functions,
-- and the column drops use IF EXISTS.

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

create or replace function public.billing_refund_finish(p_refund uuid, p_ok boolean, p_ref text, p_message text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare r public.billing_refunds; pay public.billing_payments; inv public.billing_invoices;
  returned bigint; fee_back bigint;
begin
  select * into r from public.billing_refunds where id = p_refund for update;
  if not found then raise exception 'refund_not_found'; end if;
  if r.status <> 'pending' then return jsonb_build_object('refund', to_jsonb(r), 'already', true); end if;
  if not p_ok then
    update public.billing_refunds set status = 'failed', failure_message = left(p_message, 300), provider_ref = p_ref, finished_at = now()
      where id = r.id returning * into r;
    return jsonb_build_object('refund', to_jsonb(r));
  end if;
  select * into pay from public.billing_payments where id = r.payment_id for update;
  update public.billing_payments set amount_refunded_cents = amount_refunded_cents + r.amount_cents where id = pay.id returning * into pay;
  update public.billing_invoices set amount_refunded_cents = amount_refunded_cents + r.amount_cents, updated_at = now()
    where id = r.invoice_id returning * into inv;
  update public.billing_refunds set status = 'succeeded', provider_ref = p_ref, finished_at = now() where id = r.id returning * into r;
  -- The card/bank money goes back out. Stayblz's fee comes back in proportion to this refund.
  if pay.channel <> 'offline' then
    if pay.stable_id is not null then
      insert into public.billing_ledger (holder, stable_id, entry, amount_cents, invoice_id, payment_id, refund_id, test)
        values ('stable', pay.stable_id, 'refund', -r.amount_cents, r.invoice_id, pay.id, r.id, pay.test);
      select coalesce(sum(amount_cents), 0) into returned
        from public.billing_ledger
        where payment_id = pay.id and holder = 'stable' and entry = 'fee' and amount_cents > 0;
      -- Only the Stayblz platform fee comes back. The card processing fee stays, because Stripe keeps its fee.
      if pay.amount_cents > 0 and pay.fee_cents > returned then
        if pay.amount_refunded_cents >= pay.amount_cents then
          fee_back := least(pay.fee_cents - returned, pay.fee_cents);
        else
          fee_back := least(pay.fee_cents - returned, (pay.fee_cents * r.amount_cents + pay.amount_cents / 2) / pay.amount_cents);
        end if;
        if fee_back > 0 then
          insert into public.billing_ledger (holder, stable_id, entry, amount_cents, invoice_id, payment_id, refund_id, test)
            values ('stable', pay.stable_id, 'fee', fee_back, r.invoice_id, pay.id, r.id, pay.test);
          insert into public.billing_ledger (holder, entry, amount_cents, invoice_id, payment_id, refund_id, test)
            values ('platform', 'fee_income', -fee_back, r.invoice_id, pay.id, r.id, pay.test);
        end if;
      end if;
    else
      insert into public.billing_ledger (holder, entry, amount_cents, invoice_id, payment_id, refund_id, test)
        values ('platform', 'refund', -r.amount_cents, r.invoice_id, pay.id, r.id, pay.test);
    end if;
  end if;
  perform public.billing_event(r.created_by, pay.account_id, pay.stable_id, r.invoice_id, pay.id, 'payment.refunded',
    jsonb_build_object('amount', r.amount_cents, 'reason', r.reason));
  return jsonb_build_object('refund', to_jsonb(r), 'payment', public.billing_payment_json(pay),
    'invoice', public.billing_invoice_json(inv, false));
end $$;

create or replace function public.billing_refund_update(p_provider text, p_ref text, p_ok boolean, p_message text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare r public.billing_refunds; pay public.billing_payments; fee_back bigint;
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
        select coalesce(sum(amount_cents), 0) into fee_back
          from public.billing_ledger
          where refund_id = r.id and holder = 'stable' and entry = 'fee' and amount_cents > 0;
        if fee_back > 0 then
          insert into public.billing_ledger (holder, stable_id, entry, amount_cents, invoice_id, payment_id, refund_id, test)
            values ('stable', pay.stable_id, 'fee', -fee_back, r.invoice_id, pay.id, r.id, pay.test);
          insert into public.billing_ledger (holder, entry, amount_cents, invoice_id, payment_id, refund_id, test)
            values ('platform', 'fee_income', fee_back, r.invoice_id, pay.id, r.id, pay.test);
        end if;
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

alter table public.billing_payments drop column if exists surcharge_cents;
alter table public.billing_payments drop column if exists platform_fee_cents;
alter table public.billing_merchants drop column if exists pass_card_fees;
