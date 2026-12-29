-- Edit an open, unpaid Barn Office invoice after it was sent.
-- Additive. Does not replace billing_invoice_save or billing_pay_start.
-- Not applied by deploy. Undo: migrations/202701040001_billing_invoice_edit.down.sql
-- The API keeps working before this file is applied: draft save stays on billing_invoice_save,
-- and payments stay on billing_pay_start until billing_pay_start_checked exists.

begin;

-- Same line rules as billing_invoice_save. Open invoices keep number, status, and pay_token.
create or replace function public.billing_invoice_edit(
  p_stable uuid,
  p_actor uuid,
  p_invoice uuid,
  p_lines jsonb,
  p_memo text,
  p_due_on date,
  p_updated_at timestamptz
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare inv public.billing_invoices; l jsonb; pos integer := 0; qty numeric; unit bigint; share integer;
  horse uuid; hname text; charge uuid; cat text; old_charges uuid[] := '{}';
  before_total bigint; before_tax bigint; before_due date; before_memo text;
begin
  if p_invoice is null then raise exception 'invoice_not_found'; end if;
  select * into inv from public.billing_invoices where id = p_invoice and stable_id = p_stable for update;
  if not found then raise exception 'invoice_not_found'; end if;
  if inv.issuer <> 'stable' or inv.kind <> 'stable' then raise exception 'invoice_not_found'; end if;
  if p_updated_at is null then raise exception 'updated_at_required'; end if;
  if inv.updated_at is distinct from p_updated_at then raise exception 'invoice_changed'; end if;

  if inv.status = 'draft' then raise exception 'invoice_not_draft'; end if;
  if inv.status = 'paid' then raise exception 'invoice_paid'; end if;
  if inv.status = 'void' then raise exception 'invoice_cancelled'; end if;
  if inv.status = 'uncollectible' then raise exception 'invoice_uncollectible'; end if;
  if inv.status <> 'open' then raise exception 'invoice_not_editable'; end if;
  if inv.amount_paid_cents > 0 then raise exception 'invoice_has_payment'; end if;
  if exists (select 1 from public.billing_payments where invoice_id = inv.id and status in ('pending', 'processing')) then
    raise exception 'payment_in_progress';
  end if;
  if exists (select 1 from public.billing_payments where invoice_id = inv.id and status = 'succeeded') then
    raise exception 'invoice_has_payment';
  end if;
  if exists (
    select 1 from public.billing_disputes d
     where d.invoice_id = inv.id and d.status in ('needs_response', 'under_review')
  ) then
    raise exception 'invoice_disputed';
  end if;

  if p_lines is null or jsonb_typeof(p_lines) <> 'array' or jsonb_array_length(p_lines) not between 1 and 100 then
    raise exception 'invalid_lines';
  end if;

  before_total := inv.total_cents;
  before_tax := inv.tax_cents;
  before_due := inv.due_on;
  before_memo := inv.memo;

  select coalesce(array_agg(charge_id), '{}') into old_charges from public.billing_invoice_lines
   where invoice_id = inv.id and charge_id is not null;
  delete from public.billing_invoice_lines where invoice_id = inv.id;

  for l in select * from jsonb_array_elements(p_lines) loop
    cat := l ->> 'category';
    if cat is null or cat not in ('training', 'board', 'vet', 'farrier', 'transport', 'race_fees', 'jockey', 'supplies', 'breeding',
                                  'sale', 'other', 'credit') then raise exception 'invalid_lines'; end if;
    if jsonb_typeof(l -> 'quantity') <> 'number' or jsonb_typeof(l -> 'unitCents') <> 'number' then raise exception 'invalid_lines'; end if;
    qty := (l ->> 'quantity')::numeric;
    if qty <= 0 or qty > 10000 or qty <> round(qty, 2) then raise exception 'invalid_lines'; end if;
    if (l ->> 'unitCents')::numeric <> floor((l ->> 'unitCents')::numeric) then raise exception 'invalid_lines'; end if;
    unit := (l ->> 'unitCents')::bigint;
    if unit not between -100000000 and 100000000 or (cat = 'credit' and unit > 0) or (cat <> 'credit' and unit < 0) then
      raise exception 'invalid_lines';
    end if;
    share := null;
    if l ? 'shareBps' and jsonb_typeof(l -> 'shareBps') = 'number' then
      share := (l ->> 'shareBps')::integer;
      if share not between 1 and 10000 then raise exception 'invalid_lines'; end if;
    end if;
    if length(btrim(coalesce(l ->> 'description', ''))) not between 1 and 200 then raise exception 'invalid_lines'; end if;
    horse := null; hname := '';
    if coalesce(l ->> 'horseId', '') <> '' then
      select h.id, coalesce(h.inventory ->> 'horseName', '') into horse, hname from public.member_horses h
       where h.id::text = l ->> 'horseId' and h.stable_id = p_stable;
      if horse is null then raise exception 'horse_not_found'; end if;
    end if;
    charge := null;
    if coalesce(l ->> 'chargeId', '') <> '' then
      select ch.id into charge from public.billing_charges ch where ch.id::text = l ->> 'chargeId' and ch.stable_id = p_stable
         and (ch.status = 'unbilled' or ch.id = any(old_charges));
    end if;
    insert into public.billing_invoice_lines (invoice_id, position, category, description, quantity, unit_cents, share_bps, taxable,
      amount_cents, horse_id, horse_name, service_on, charge_id)
    values (inv.id, pos, cat, btrim(l ->> 'description'), qty, unit, share, coalesce((l ->> 'taxable')::boolean, false),
      public.billing_line_amount(qty, unit, share), horse, left(hname, 120),
      case when coalesce(l ->> 'serviceOn', '') ~ '^\d{4}-\d{2}-\d{2}$' then (l ->> 'serviceOn')::date end, charge);
    pos := pos + 1;
  end loop;

  update public.billing_invoices set
    memo = left(coalesce(p_memo, ''), 1000),
    due_on = p_due_on,
    updated_at = now()
  where id = inv.id;

  update public.billing_charges set status = 'billed', billed_at = coalesce(billed_at, now()), updated_at = now()
   where id in (select charge_id from public.billing_invoice_lines where invoice_id = inv.id and charge_id is not null);
  update public.billing_charges bc set status = 'unbilled', billed_at = null, updated_at = now()
   where bc.id = any(old_charges)
     and not exists (select 1 from public.billing_invoice_lines l join public.billing_invoices i on i.id = l.invoice_id
                      where l.charge_id = bc.id and i.status <> 'void');

  perform public.billing_invoice_recalc(inv.id);
  select * into inv from public.billing_invoices where id = inv.id;
  if inv.total_cents < 0 then raise exception 'negative_total'; end if;
  -- Sent invoices with a pay link keep the same $0.50 floor as send. Imported balances already under that floor stay editable.
  if inv.pay_token is not null and inv.total_cents > 0 and inv.total_cents < 50 and before_total >= 50 then
    raise exception 'amount_too_small';
  end if;
  -- Status, number, and pay_token stay as they were. Recalc only rewrites totals.
  if inv.status <> 'open' then raise exception 'invoice_not_editable'; end if;

  perform public.billing_event(p_actor, inv.account_id, p_stable, inv.id, null, 'invoice.edited',
    jsonb_build_object(
      'number', inv.number,
      'beforeTotal', before_total,
      'afterTotal', inv.total_cents,
      'beforeTax', before_tax,
      'afterTax', inv.tax_cents,
      'beforeDueOn', before_due,
      'afterDueOn', inv.due_on,
      'beforeMemo', before_memo,
      'afterMemo', inv.memo
    ));
  return public.billing_invoice_json(inv, true) || jsonb_build_object('payToken', inv.pay_token);
end $$;

-- Locks the invoice, refuses a stale quoted balance, then starts payment with the existing function.
-- Fee and amount rules stay inside billing_pay_start.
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
  -- Card amounts are computed from the balance. If that balance moved, refuse instead of charging the old quote.
  if p_amount is not null and p_channel in ('card', 'keyed', 'reader') and inv.issuer = 'stable' then
    if p_amount < due then raise exception 'invoice_changed'; end if;
  elsif p_amount is not null and p_channel = 'bank' and p_amount <> due then
    raise exception 'invoice_changed';
  end if;
  return public.billing_pay_start(p_invoice, p_payer, p_channel, p_method_id, p_method, p_amount, p_key, p_actor,
    p_auto, p_offline_kind, p_reference, p_provider, p_test);
end $$;

revoke all on function public.billing_invoice_edit(uuid, uuid, uuid, jsonb, text, date, timestamptz) from public, anon, authenticated;
grant execute on function public.billing_invoice_edit(uuid, uuid, uuid, jsonb, text, date, timestamptz) to service_role;
revoke all on function public.billing_pay_start_checked(uuid, uuid, text, uuid, jsonb, bigint, text, uuid, boolean, text, text, text, boolean, bigint) from public, anon, authenticated;
grant execute on function public.billing_pay_start_checked(uuid, uuid, text, uuid, jsonb, bigint, text, uuid, boolean, text, text, text, boolean, bigint) to service_role;

notify pgrst, 'reload schema';
commit;
