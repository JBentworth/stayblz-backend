-- Payer service fee and credit surcharge columns, and amount rules that allow those fees.
-- Additive. Not applied by deploy. Undo: migrations/202701070001_payer_fees.down.sql
-- Flag off keeps today's payment amounts: the API still sends the invoice balance for bank payments.

begin;

alter table public.billing_payments add column if not exists payer_fee_cents bigint not null default 0 check (payer_fee_cents >= 0);
alter table public.billing_payments add column if not exists service_fee_cents bigint not null default 0 check (service_fee_cents >= 0);
alter table public.billing_payments add column if not exists card_surcharge_cents bigint not null default 0 check (card_surcharge_cents >= 0);
alter table public.billing_payments add column if not exists barn_covered_cents bigint not null default 0 check (barn_covered_cents >= 0);
alter table public.billing_payments add column if not exists payer_fee_kind text;
alter table public.billing_payments add column if not exists card_without_surcharge boolean not null default false;
alter table public.billing_payments add column if not exists fee_label text;

alter table public.nomination_payees add column if not exists stripe_account_ref text;

alter table public.horse_nomination_payments drop constraint if exists horse_nomination_payments_method_check;
alter table public.horse_nomination_payments add constraint horse_nomination_payments_method_check
  check (method is null or method in ('card', 'ach', 'check', 'manual', 'zelle', 'venmo'));

create or replace function public.billing_payment_json(p public.billing_payments) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'id', p.id, 'invoiceId', p.invoice_id, 'stableId', p.stable_id, 'channel', p.channel,
    'method', p.method - 'ref', 'offlineKind', p.offline_kind, 'reference', p.reference,
    'amount', p.amount_cents, 'fee', p.fee_cents, 'net', p.amount_cents - p.fee_cents, 'refunded', p.amount_refunded_cents,
    'cardFee', p.surcharge_cents, 'platformFee', p.platform_fee_cents,
    'serviceFee', p.service_fee_cents, 'cardSurcharge', p.card_surcharge_cents, 'payerFee', p.payer_fee_cents,
    'invoiceAmount', p.amount_cents - p.surcharge_cents,
    'receipt', case
      when p.service_fee_cents > 0 or p.card_surcharge_cents > 0 then jsonb_build_array(
        jsonb_build_object('label', 'Invoice', 'amount', p.amount_cents - p.surcharge_cents),
        jsonb_build_object('label', 'Service fee', 'amount', p.service_fee_cents),
        jsonb_build_object('label', 'Credit card surcharge', 'amount', p.card_surcharge_cents),
        jsonb_build_object('label', 'Total', 'amount', p.amount_cents))
      else jsonb_build_array(
        jsonb_build_object('label', 'Invoice', 'amount', p.amount_cents - p.surcharge_cents),
        jsonb_build_object('label', 'Card processing fee', 'amount', p.surcharge_cents),
        jsonb_build_object('label', 'Total', 'amount', p.amount_cents))
      end,
    'status', p.status, 'failureCode', p.failure_code, 'failureMessage', p.failure_message, 'test', p.test, 'auto', p.auto,
    'createdAt', p.created_at, 'finishedAt', p.finished_at, 'settlesAt', p.settles_at,
    'needsAction', p.needs_action and p.status = 'pending',
    'dispute', (select jsonb_build_object('status', d.status, 'amount', d.amount_cents, 'fee', d.fee_cents,
                  'reason', d.reason, 'respondBy', d.respond_by)
                from public.billing_disputes d where d.payment_id = p.id order by d.created_at desc limit 1))
$$;

-- Card channels may add a surcharge up to the invoice. Bank channels may add a service fee.
-- The API recomputes the exact fee. A zero extra keeps today's bank rule: pay the balance.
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
  if p_channel = 'offline' then
    if amt > due then raise exception 'invalid_amount'; end if;
  elsif p_channel in ('card', 'keyed', 'reader') and inv.issuer = 'stable' then
    -- Today's card surcharge stays within 3%. A payer service fee can be the $1 minimum, which is over 3% on a small invoice.
    if amt < due or surcharge > greatest(surcharge_cap, due) then raise exception 'invalid_amount'; end if;
  elsif p_channel = 'bank' and inv.issuer = 'stable' then
    if amt < due or surcharge > due then raise exception 'invalid_amount'; end if;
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

create or replace function public.billing_pay_start_checked(
  p_invoice uuid, p_payer uuid, p_channel text, p_method_id uuid,
  p_method jsonb, p_amount bigint, p_key text, p_actor uuid, p_auto boolean, p_offline_kind text, p_reference text,
  p_provider text, p_test boolean, p_expected_due bigint
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare inv public.billing_invoices; pay public.billing_payments; due bigint;
begin
  if p_key is not null then
    select * into pay from public.billing_payments where idempotency_key = p_key;
    if found then
      return public.billing_pay_start(p_invoice, p_payer, p_channel, p_method_id, p_method, p_amount, p_key, p_actor,
        p_auto, p_offline_kind, p_reference, p_provider, p_test);
    end if;
  end if;
  select * into inv from public.billing_invoices where id = p_invoice for update;
  if not found then raise exception 'invoice_not_found'; end if;
  due := inv.total_cents - inv.amount_paid_cents;
  if p_expected_due is not null and due <> p_expected_due then raise exception 'invoice_changed'; end if;
  if p_amount is not null and p_channel in ('card', 'keyed', 'reader', 'bank') and inv.issuer = 'stable' then
    if p_amount < due then raise exception 'invoice_changed'; end if;
  end if;
  return public.billing_pay_start(p_invoice, p_payer, p_channel, p_method_id, p_method, p_amount, p_key, p_actor,
    p_auto, p_offline_kind, p_reference, p_provider, p_test);
end $$;

notify pgrst, 'reload schema';
commit;
