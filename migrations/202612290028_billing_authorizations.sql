-- Billing authorizations, card-surcharge acceptance, autopay mandates, and the profile consent ledger.
-- Additive. Not applied by deploy. Undo: migrations/202612290028_billing_authorizations.down.sql

begin;

-- Profile consent ledger. Append-only except for a later revoke stamp.
create table if not exists public.user_billing_consents (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.accounts(id) on delete cascade,
  stable_id uuid,
  consent_kind text not null check (consent_kind in (
    'paid_feature', 'merchant_terms', 'pass_card_fees', 'card_surcharge', 'autopay_mandate', 'anna_action'
  )),
  feature_key text,
  terms_version text,
  disclosure_summary text,
  amount_cents bigint,
  surcharge_cents bigint,
  payment_method_last4 text check (payment_method_last4 is null or payment_method_last4 ~ '^[0-9]{4}$'),
  accepted_at timestamptz not null default now(),
  ip_address text check (ip_address is null or char_length(ip_address) <= 80),
  user_agent text check (user_agent is null or char_length(user_agent) <= 300),
  revoked_at timestamptz,
  revoked_by uuid,
  metadata jsonb not null default '{}'::jsonb
);

create index if not exists user_billing_consents_user
  on public.user_billing_consents (user_id, accepted_at desc);
create index if not exists user_billing_consents_stable
  on public.user_billing_consents (stable_id, consent_kind, accepted_at desc)
  where stable_id is not null;

alter table public.user_billing_consents enable row level security;
revoke all on public.user_billing_consents from public, anon, authenticated;
grant select, insert, update on public.user_billing_consents to service_role;

alter table public.billing_payments add column if not exists accepted_total_cents bigint;
alter table public.billing_payments add column if not exists accepted_surcharge_cents bigint;
alter table public.billing_payments add column if not exists fee_terms_version text;
alter table public.billing_payments add column if not exists accepted_at timestamptz;
alter table public.billing_payments add column if not exists accepted_ip text;
alter table public.billing_payments add column if not exists accepted_user_agent text;

alter table public.billing_autopay add column if not exists mandate_version text;
alter table public.billing_autopay add column if not exists accepted_at timestamptz;
alter table public.billing_autopay add column if not exists accepted_ip text;
alter table public.billing_autopay add column if not exists accepted_user_agent text;
alter table public.billing_autopay add column if not exists surcharge_disclosed boolean not null default false;
alter table public.billing_autopay add column if not exists revoked_at timestamptz;
alter table public.billing_autopay add column if not exists revoked_by uuid;

alter table public.billing_merchants add column if not exists terms_version text;
alter table public.billing_merchants add column if not exists terms_accepted_ip text;
alter table public.billing_merchants add column if not exists terms_accepted_user_agent text;

alter table public.billing_ledger add column if not exists detail jsonb not null default '{}'::jsonb;

-- Credit-card surcharge cannot exceed 3% of the invoice balance.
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
  if inv.status <> 'open' then raise exception 'invoice_not_payable'; end if;
  if exists (select 1 from public.billing_payments where invoice_id = p_invoice and status in ('pending', 'processing')) then
    raise exception 'payment_in_progress';
  end if;
  due := inv.total_cents - inv.amount_paid_cents;
  if due <= 0 then raise exception 'invoice_not_payable'; end if;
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
  invoice_part bigint; fee_detail jsonb;
begin
  select * into pay from public.billing_payments where id = p_payment for update;
  if not found then raise exception 'payment_not_found'; end if;
  if pay.status in ('succeeded', 'failed') then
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
  update public.billing_payments set status = 'succeeded', needs_action = false, provider_ref = coalesce(p_ref, provider_ref),
    finished_at = now() where id = p_payment returning * into pay;
  invoice_part := pay.amount_cents - pay.surcharge_cents;
  fully := inv.amount_paid_cents + invoice_part >= inv.total_cents;
  update public.billing_invoices set
    amount_paid_cents = amount_paid_cents + invoice_part,
    status = case when fully then 'paid' else status end,
    paid_at = case when fully then now() else paid_at end,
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
  if fully then perform public.billing_after_paid(inv.id); end if;
  perform public.billing_event(pay.created_by, pay.account_id, pay.stable_id, inv.id, pay.id, 'payment.succeeded',
    jsonb_build_object(
      'amount', pay.amount_cents, 'fee', pay.fee_cents, 'channel', pay.channel, 'paid', fully,
      'surchargeCents', pay.surcharge_cents, 'platformFeeCents', pay.platform_fee_cents,
      'processorFeeCents', greatest(pay.fee_cents - pay.platform_fee_cents, 0)));
  select * into inv from public.billing_invoices where id = inv.id;
  return jsonb_build_object('payment', public.billing_payment_json(pay), 'invoice', public.billing_invoice_json(inv, false), 'paid', fully);
end $$;

-- Revoked autopay rows stay as history and no longer collect.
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
       where a.account_id = i.account_id and a.stable_id = i.stable_id and bm.status = 'active' and a.revoked_at is null;
    end if;
    select * into m from public.billing_methods where id = mid;
    out := out || jsonb_build_array(jsonb_build_object('invoiceId', i.id, 'kind', i.kind, 'accountId', i.account_id,
      'stableId', i.stable_id, 'subscriptionId', i.subscription_id, 'attempts', i.attempts,
      'method', case when mid is null then null else jsonb_build_object('id', m.id, 'type', m.type, 'ref', m.provider_ref,
        'brand', m.brand, 'last4', m.last4, 'bankName', m.bank_name, 'expMonth', m.exp_month, 'expYear', m.exp_year) end));
  end loop;
  return out;
end $$;

create or replace function public.billing_invoice_send(p_stable uuid, p_invoice uuid, p_actor uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare m public.billing_merchants; inv public.billing_invoices; payer uuid; auto boolean := false; alert jsonb := null;
  n integer; num text;
begin
  select * into m from public.billing_merchants where stable_id = p_stable for update;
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
  if coalesce(inv.bill_to ->> 'email', '') <> '' then
    select a.id into payer from public.accounts a where lower(a.email) = lower(inv.bill_to ->> 'email') and a.status = 'active' limit 1;
  end if;
  if payer is not null then
    auto := exists (select 1 from public.billing_autopay a join public.billing_methods bm on bm.id = a.method_id
                     where a.account_id = payer and a.stable_id = p_stable and bm.status = 'active' and a.revoked_at is null);
  end if;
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

create or replace function public.billing_overview(p_account uuid, p_email text) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'settings', (select jsonb_build_object('mode', s.mode, 'enforcePaywalls', s.enforce_paywalls) from public.billing_settings s where s.id),
    'profile', (select jsonb_build_object('name', p.name, 'email', p.email, 'line1', p.line1, 'line2', p.line2, 'city', p.city,
                  'region', p.region, 'postal', p.postal, 'country', p.country, 'defaultMethodId', p.default_method_id)
                from public.billing_profiles p where p.account_id = p_account),
    'methods', coalesce((select jsonb_agg(jsonb_build_object('id', m.id, 'type', m.type, 'brand', m.brand, 'last4', m.last4,
                  'expMonth', m.exp_month, 'expYear', m.exp_year, 'bankName', m.bank_name, 'holderName', m.holder_name,
                  'test', m.test, 'createdAt', m.created_at) order by m.created_at desc)
                from public.billing_methods m where m.account_id = p_account and m.status = 'active'), '[]'),
    'subscriptions', coalesce((select jsonb_agg(public.billing_sub_json(s) order by s.created_at desc)
                from public.billing_subscriptions s where s.account_id = p_account
                  and (s.status <> 'canceled' or s.ended_at > now() - interval '90 days')
                  and s.cancel_reason is distinct from 'replaced'), '[]'),
    'features', to_jsonb(public.billing_features(p_account)),
    'trialUsed', coalesce((select jsonb_agg(distinct s.family) from public.billing_subscriptions s
                  where s.account_id = p_account and (s.status <> 'canceled' or s.cancel_reason is distinct from 'replaced')), '[]'),
    'bills', coalesce((select jsonb_agg(public.billing_invoice_json(i, false) order by i.due_on, i.created_at)
                from public.billing_invoices i where i.issuer = 'stable' and i.status = 'open'
                  and (i.account_id = p_account or (coalesce(p_email, '') <> '' and lower(i.bill_to ->> 'email') = lower(p_email)))), '[]'),
    'autopay', coalesce((select jsonb_agg(jsonb_build_object('stableId', a.stable_id, 'stableName', st.name, 'methodId', a.method_id,
                  'createdAt', a.created_at) order by st.name)
                from public.billing_autopay a join public.member_stables st on st.id = a.stable_id
                where a.account_id = p_account and a.revoked_at is null), '[]'),
    'billers', coalesce((select jsonb_agg(jsonb_build_object('stableId', x.stable_id, 'stableName', st.name) order by st.name)
                from (select distinct i.stable_id from public.billing_invoices i where i.issuer = 'stable' and i.status <> 'draft'
                        and (i.account_id = p_account or (coalesce(p_email, '') <> '' and lower(i.bill_to ->> 'email') = lower(p_email)))) x
                join public.member_stables st on st.id = x.stable_id), '[]'),
    'catalog', coalesce((select jsonb_agg(jsonb_build_object('id', c.id, 'kind', c.kind, 'family', c.family, 'name', c.name,
                  'description', c.description, 'amount', c.amount_cents, 'currency', c.currency, 'interval', c.interval,
                  'trialDays', c.trial_days, 'features', c.features, 'effect', c.effect, 'effectDays', c.effect_days)
                  order by c.sort, c.id)
                from public.billing_catalog c where c.status = 'active'), '[]'),
    'mandateVersion', 'autopay-mandate-v1')
$$;

create or replace function public.billing_payer_invoice(p_invoice uuid, p_account uuid, p_email text) returns jsonb
language sql stable security definer set search_path = '' as $$
  select (select public.billing_invoice_json(i, true) || public.billing_invoice_activity(i.id)
            || jsonb_build_object('autopay', exists (select 1 from public.billing_autopay a
                                                      where a.account_id = p_account and a.stable_id = i.stable_id
                                                        and a.revoked_at is null))
          from public.billing_invoices i where i.id = p_invoice and public.billing_payer_can_see(i, p_account, p_email))
$$;

-- Keep the assistant audit append-only even for the service role.
do $$
begin
  if to_regclass('public.barn_assistant_audit') is not null then
    drop trigger if exists barn_assistant_audit_append_only on public.barn_assistant_audit;
    create trigger barn_assistant_audit_append_only
      before update or delete on public.barn_assistant_audit
      for each row execute function public.billing_append_only();
  end if;
end $$;

notify pgrst, 'reload schema';
commit;
