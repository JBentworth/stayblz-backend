-- Keep an invoice from collecting more than its balance, and name an already-paid bill.
-- Additive. Replaces billing_pay_start and billing_pay_finish. Does not change fee math.
-- Not applied by deploy. Undo: migrations/202701070001_invoice_pay_once.down.sql
-- Until this file is applied, the API still starts payments on the current functions.
-- The invoice row already refuses amount_paid_cents above total_cents.

begin;

create or replace function public.billing_pay_start(p_invoice uuid, p_payer uuid, p_channel text, p_method_id uuid,
  p_method jsonb, p_amount bigint, p_key text, p_actor uuid, p_auto boolean, p_offline_kind text, p_reference text,
  p_provider text, p_test boolean)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare inv public.billing_invoices; pay public.billing_payments; s public.billing_settings; m public.billing_merchants;
  bm public.billing_methods; due bigint; amt bigint; surcharge bigint; surcharge_cap bigint;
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
  if inv.status = 'paid' then raise exception 'invoice_already_paid'; end if;
  if inv.status <> 'open' then raise exception 'invoice_not_payable'; end if;
  if exists (select 1 from public.billing_payments where invoice_id = p_invoice and status in ('pending', 'processing')) then
    raise exception 'payment_in_progress';
  end if;
  due := inv.total_cents - inv.amount_paid_cents;
  if due <= 0 then raise exception 'invoice_already_paid'; end if;
  amt := coalesce(p_amount, due);
  surcharge := greatest(amt - due, 0);
  surcharge_cap := round(due * 300 / 10000.0);
  if amt <= 0 then raise exception 'invalid_amount'; end if;
  if p_channel not in ('card', 'bank', 'keyed', 'reader', 'offline') then raise exception 'invalid_channel'; end if;
  if p_channel in ('keyed', 'reader', 'offline') and inv.issuer <> 'stable' then raise exception 'invalid_channel'; end if;
  -- Card channels may add a surcharge. Every other online channel still pays the balance exactly.
  if p_channel = 'offline' then
    if amt > due then raise exception 'invalid_amount'; end if;
  elsif p_channel in ('card', 'keyed', 'reader') and inv.issuer = 'stable' then
    if amt < due or surcharge > surcharge_cap then raise exception 'invalid_amount'; end if;
  elsif amt <> due then
    raise exception 'invalid_amount';
  end if;
  if p_channel in ('card', 'keyed', 'reader') and not inv.allow_card then raise exception 'method_not_accepted'; end if;
  if p_channel = 'bank' and not inv.allow_bank then raise exception 'method_not_accepted'; end if;
  if p_channel <> 'offline' and due < 50 then raise exception 'amount_too_small'; end if;
  if p_channel = 'offline' and (p_offline_kind is null or p_offline_kind not in ('cash', 'check', 'bank_transfer', 'other')) then
    raise exception 'invalid_channel';
  end if;
  select * into s from public.billing_settings where id;
  if p_channel <> 'offline' then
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
    amount_cents, fee_cents, surcharge_cents, platform_fee_cents, cost_cents, status, provider, test, auto, idempotency_key, created_by)
  values (inv.id, inv.stable_id, p_payer, p_channel, p_method_id, coalesce(p_method, '{}'),
    case when p_channel = 'offline' then p_offline_kind end, left(coalesce(p_reference, ''), 80),
    amt, case when inv.issuer = 'stable' then public.billing_rate(s.fees, p_channel, amt) else 0 end,
    surcharge, 0,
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
  invoice_part bigint; applied bigint; due bigint; overpay boolean := false; fee_detail jsonb; late boolean := false;
  was_open boolean;
begin
  select * into pay from public.billing_payments where id = p_payment for update;
  if not found then raise exception 'payment_not_found'; end if;
  -- A late processor success after we recorded a failure can still land. Apply it only up to the remaining balance.
  if pay.status = 'failed' and p_status = 'succeeded' then
    late := true;
  elsif pay.status in ('succeeded', 'failed') then
    select * into inv from public.billing_invoices where id = pay.invoice_id;
    return jsonb_build_object('payment', public.billing_payment_json(pay), 'invoice', public.billing_invoice_json(inv, false),
                              'paid', inv.status = 'paid', 'already', true);
  end if;
  if p_status = 'requires_action' then
    if pay.status = 'pending' then
      fully := pay.needs_action;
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
  was_open := inv.status = 'open';
  update public.billing_payments set status = 'succeeded', needs_action = false, provider_ref = coalesce(p_ref, provider_ref),
    failure_code = null, failure_message = null, finished_at = now() where id = p_payment returning * into pay;
  invoice_part := pay.amount_cents - coalesce(pay.surcharge_cents, 0);
  due := greatest(inv.total_cents - inv.amount_paid_cents, 0);
  applied := case when was_open then least(invoice_part, due) else 0 end;
  overpay := applied < invoice_part;
  fully := inv.amount_paid_cents + applied >= inv.total_cents;
  update public.billing_invoices set
    amount_paid_cents = least(inv.total_cents, amount_paid_cents + applied),
    status = case when fully and status = 'open' then 'paid' else status end,
    paid_at = case when fully and status = 'open' then now() else paid_at end,
    auto_collect = case when fully then false else auto_collect end,
    next_attempt_at = case when fully then null else next_attempt_at end,
    lock_until = null,
    updated_at = now()
  where id = inv.id returning * into inv;

  fee_detail := jsonb_build_object(
    'platformFeeCents', pay.platform_fee_cents,
    'processorFeeCents', greatest(pay.fee_cents - pay.platform_fee_cents, 0),
    'surchargeCents', pay.surcharge_cents
  );

  if pay.channel <> 'offline' then
    select * into s from public.billing_settings where id;
    if inv.issuer = 'stable' then
      avail := now() + make_interval(days => s.payout_delay_days);
      insert into public.billing_ledger (holder, stable_id, entry, amount_cents, invoice_id, payment_id, available_at, test, detail)
        values ('stable', inv.stable_id, 'payment', pay.amount_cents, inv.id, pay.id, avail, pay.test, fee_detail);
      if pay.fee_cents > 0 then
        insert into public.billing_ledger (holder, stable_id, entry, amount_cents, invoice_id, payment_id, available_at, test, detail)
          values ('stable', inv.stable_id, 'fee', -pay.fee_cents, inv.id, pay.id, avail, pay.test, fee_detail);
        insert into public.billing_ledger (holder, entry, amount_cents, invoice_id, payment_id, test, detail)
          values ('platform', 'fee_income', pay.fee_cents, inv.id, pay.id, pay.test, fee_detail);
      end if;
    else
      insert into public.billing_ledger (holder, entry, amount_cents, invoice_id, payment_id, test, detail)
        values ('platform', 'sale', pay.amount_cents, inv.id, pay.id, pay.test, fee_detail);
    end if;
  end if;
  if was_open and fully then perform public.billing_after_paid(inv.id); end if;
  perform public.billing_event(pay.created_by, pay.account_id, pay.stable_id, inv.id, pay.id, 'payment.succeeded',
    jsonb_build_object(
      'amount', pay.amount_cents, 'fee', pay.fee_cents, 'channel', pay.channel, 'paid', fully,
      'surchargeCents', pay.surcharge_cents, 'platformFeeCents', pay.platform_fee_cents,
      'processorFeeCents', greatest(pay.fee_cents - pay.platform_fee_cents, 0),
      'appliedCents', applied, 'overpay', overpay, 'lateSuccess', late));
  if overpay then
    perform public.billing_event(pay.created_by, pay.account_id, pay.stable_id, inv.id, pay.id, 'payment.overpay',
      jsonb_build_object('amount', pay.amount_cents, 'appliedCents', applied, 'channel', pay.channel, 'lateSuccess', late));
  end if;
  select * into inv from public.billing_invoices where id = inv.id;
  return jsonb_build_object('payment', public.billing_payment_json(pay), 'invoice', public.billing_invoice_json(inv, false),
                            'paid', inv.status = 'paid', 'overpay', overpay);
end $$;

notify pgrst, 'reload schema';
commit;
