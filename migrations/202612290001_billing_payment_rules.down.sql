-- Undoes 202612290001_billing_payment_rules.sql. Apply it only with approval, and only after the API that uses it is no
-- longer deployed. Puts back the functions as they were and drops the new ones.
--
-- What it can't undo: plans and featured days already ended by a lost dispute stay ended. The pause switches, the payout
-- holds, the "may buy again" marks and the processor's payout dates are dropped: a paused or held stable works again, and
-- a payment whose date wasn't known yet goes back to the estimated one. Bank accounts that bounced can be charged again.
-- Dispute fees already on Stayblz's side of the books stay there.

begin;

drop trigger if exists billing_settings_went_live on public.billing_settings;

-- A plan ended by a dispute keeps its row; the older list of reasons calls it "admin".
update public.billing_subscriptions set cancel_reason = 'admin' where cancel_reason = 'disputed';
alter table public.billing_subscriptions drop constraint if exists billing_subscriptions_cancel_reason_check;
alter table public.billing_subscriptions add constraint billing_subscriptions_cancel_reason_check
  check (cancel_reason in ('requested', 'payment_failed', 'replaced', 'admin', 'incomplete', 'test_mode_ended'));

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

create or replace function public.billing_after_paid(p_invoice uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare inv public.billing_invoices; cat public.billing_catalog; days integer;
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
       where id = (inv.target ->> 'listingId')::uuid;
    elsif cat.effect = 'stallion_feature' and inv.target ? 'stallionId' then
      update public.stallions
         set featured_until = greatest(coalesce(featured_until, now()), now()) + make_interval(days => days)
       where id = (inv.target ->> 'stallionId')::uuid;
    end if;
  end if;
end $$;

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

create or replace function public.billing_sub_resume(p_sub uuid, p_account uuid, p_actor uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare s public.billing_subscriptions;
begin
  select * into s from public.billing_subscriptions where id = p_sub and account_id = p_account for update;
  if not found then raise exception 'subscription_not_found'; end if;
  if s.status not in ('active', 'trialing') or not s.cancel_at_period_end then raise exception 'not_resumable'; end if;
  update public.billing_subscriptions set cancel_at_period_end = false, canceled_at = null, cancel_reason = null, updated_at = now()
    where id = s.id returning * into s;
  perform public.billing_event(p_actor, s.account_id, null, null, null, 'subscription.resumed', jsonb_build_object('plan', s.plan_id));
  return jsonb_build_object('subscription', public.billing_sub_json(s));
end $$;

create or replace function public.billing_cycle(p_limit integer) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare s public.billing_subscriptions; nxt public.billing_catalog; created jsonb := '[]'; ended jsonb := '[]'; trials jsonb := '[]';
  inv_id uuid; n integer := least(greatest(coalesce(p_limit, 50), 1), 500);
begin
  for s in select * from public.billing_subscriptions
            where status in ('active', 'trialing') and current_period_end <= now()
            order by current_period_end limit n for update skip locked loop
    if s.cancel_at_period_end then
      update public.billing_subscriptions set status = 'canceled', ended_at = s.current_period_end,
        canceled_at = coalesce(canceled_at, now()), cancel_reason = coalesce(cancel_reason, 'requested'), updated_at = now()
        where id = s.id;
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

create or replace function public.billing_collect_claim(p_limit integer) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare out jsonb := '[]'; i public.billing_invoices; mid uuid; m public.billing_methods;
begin
  for i in select * from public.billing_invoices
            where status = 'open' and auto_collect and next_attempt_at <= now() and (lock_until is null or lock_until < now())
              and not exists (select 1 from public.billing_payments p where p.invoice_id = billing_invoices.id and p.status in ('pending', 'processing'))
            order by next_attempt_at limit least(greatest(coalesce(p_limit, 20), 1), 100) for update skip locked loop
    update public.billing_invoices set lock_until = now() + interval '10 minutes' where id = i.id;
    mid := null;
    if i.kind = 'subscription' then
      select coalesce((select s.method_id from public.billing_subscriptions s join public.billing_methods bm on bm.id = s.method_id
                        where s.id = i.subscription_id and bm.status = 'active'),
                      (select p.default_method_id from public.billing_profiles p join public.billing_methods bm on bm.id = p.default_method_id
                        where p.account_id = i.account_id and bm.status = 'active'))
        into mid;
    elsif i.kind = 'stable' and i.account_id is not null then
      select a.method_id into mid from public.billing_autopay a join public.billing_methods bm on bm.id = a.method_id
       where a.account_id = i.account_id and a.stable_id = i.stable_id and bm.status = 'active';
    end if;
    select * into m from public.billing_methods where id = mid;
    out := out || jsonb_build_array(jsonb_build_object('invoiceId', i.id, 'kind', i.kind, 'accountId', i.account_id,
      'stableId', i.stable_id, 'subscriptionId', i.subscription_id, 'attempts', i.attempts,
      'method', case when mid is null then null else jsonb_build_object('id', m.id, 'type', m.type, 'ref', m.provider_ref,
        'brand', m.brand, 'last4', m.last4, 'bankName', m.bank_name, 'expMonth', m.exp_month, 'expYear', m.exp_year) end));
  end loop;
  return out;
end $$;

create or replace function public.billing_by_token(p_token text) returns jsonb
language sql stable security definer set search_path = '' as $$
  select (select (public.billing_invoice_json(i, true) - 'accountId' - 'clientId' - 'target' - 'autoCollect' - 'attempts' - 'nextAttemptAt')
      || jsonb_build_object('payments', coalesce((select jsonb_agg(jsonb_build_object('id', p.id, 'amount', p.amount_cents,
           'channel', p.channel, 'method', p.method - 'ref', 'status', p.status, 'refunded', p.amount_refunded_cents,
           'createdAt', p.created_at, 'failureMessage', p.failure_message) order by p.created_at desc)
           from public.billing_payments p where p.invoice_id = i.id and p.status <> 'pending'), '[]'))
    from public.billing_invoices i
    where p_token ~ '^[0-9a-f]{64}$' and i.pay_token = p_token and i.status in ('open', 'paid'))
$$;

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

drop function if exists public.billing_test_features_end();
drop function if exists public.billing_invoices_export(uuid, date, date);
drop function if exists public.billing_admin_stables(text, integer);
drop function if exists public.billing_stable_hold(uuid, boolean, boolean, text, uuid);
drop function if exists public.billing_pause(boolean, text, uuid);
drop function if exists public.billing_buying_clear(uuid, uuid);
drop function if exists public.billing_buying_blocks();
drop function if exists public.billing_payment_available(uuid, timestamptz);
drop function if exists public.billing_available_claim(text, boolean, integer, uuid);
drop function if exists public.billing_disputed_sale(uuid, boolean);
drop function if exists public.billing_feature_take_back(uuid);
drop function if exists public.billing_buying_blocked(uuid);
drop function if exists public.billing_stable_money(uuid, boolean);
drop function if exists public.billing_method_public(jsonb);

drop index if exists public.billing_payments_available;
drop index if exists public.billing_disputes_own_sales;
alter table public.billing_settings drop column if exists paused, drop column if exists paused_at, drop column if exists pause_note;
alter table public.billing_merchants drop column if exists payments_paused, drop column if exists payouts_held,
  drop column if exists hold_note, drop column if exists hold_at;
alter table public.billing_payments drop column if exists available_from, drop column if exists available_pending,
  drop column if exists available_check_after;
alter table public.billing_methods drop column if exists blocked_at, drop column if exists blocked_reason;
alter table public.billing_disputes drop column if exists cleared_at, drop column if exists cleared_by;

do $$
declare f record;
begin
  for f in select p.oid::regprocedure as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and p.proname = any(array['billing_payment_json', 'billing_charge_json', 'billing_pay_start', 'billing_pay_finish',
              'billing_after_paid', 'billing_balance', 'billing_payout_start', 'billing_refund_start',
              'billing_dispute_update', 'billing_sub_resume', 'billing_cycle', 'billing_collect_claim',
              'billing_by_token', 'billing_admin_summary']) loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    execute format('grant execute on function %s to service_role', f.sig);
  end loop;
end $$;

notify pgrst, 'reload schema';
commit;
