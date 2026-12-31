-- Let a barn send a draft invoice before payment settings are saved.
-- Card and bank stay off until setup. Cash and check still work.
-- Additive function replace. Not applied by deploy.

begin;

create or replace function public.billing_invoice_send(p_stable uuid, p_invoice uuid, p_actor uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare m public.billing_merchants; inv public.billing_invoices; payer uuid; auto boolean := false; alert jsonb := null;
  n integer; num text; prefix text; terms integer; card_ok boolean; bank_ok boolean; has_merchant boolean;
begin
  perform pg_advisory_xact_lock(hashtext(p_stable::text));
  select * into m from public.billing_merchants where stable_id = p_stable for update;
  has_merchant := found;
  select * into inv from public.billing_invoices where id = p_invoice and stable_id = p_stable for update;
  if not found then raise exception 'invoice_not_found'; end if;
  if inv.status <> 'draft' then raise exception 'invoice_not_draft'; end if;
  if not exists (select 1 from public.billing_invoice_lines where invoice_id = inv.id) then raise exception 'empty_invoice'; end if;
  perform public.billing_invoice_recalc(inv.id);
  select * into inv from public.billing_invoices where id = inv.id;
  if inv.total_cents < 0 then raise exception 'negative_total'; end if;
  if inv.total_cents > 0 and inv.total_cents < 50 then raise exception 'amount_too_small'; end if;
  if has_merchant and not (inv.allow_card or inv.allow_bank) then raise exception 'no_payment_methods'; end if;
  if coalesce(inv.bill_to ->> 'email', '') <> '' then
    select a.id into payer from public.accounts a where lower(a.email) = lower(inv.bill_to ->> 'email') and a.status = 'active' limit 1;
  end if;
  if payer is not null and has_merchant then
    auto := exists (select 1 from public.billing_autopay a join public.billing_methods bm on bm.id = a.method_id
                     where a.account_id = payer and a.stable_id = p_stable and bm.status = 'active' and a.revoked_at is null);
  end if;
  prefix := case when has_merchant then m.invoice_prefix else 'INV' end;
  terms := case when has_merchant then m.terms_days else 15 end;
  card_ok := has_merchant and m.accept_card;
  bank_ok := has_merchant and m.accept_bank;
  if has_merchant then
    n := m.next_number;
  else
    n := 1;
  end if;
  loop
    num := prefix || '-' || lpad(n::text, 4, '0');
    exit when not exists (select 1 from public.billing_invoices where stable_id = p_stable and number = num);
    n := n + 1;
  end loop;
  update public.billing_invoices set
    number = num,
    status = case when total_cents = 0 then 'paid' else 'open' end,
    paid_at = case when total_cents = 0 then now() end,
    issued_at = now(),
    due_on = coalesce(due_on, (now() + make_interval(days => terms))::date),
    account_id = payer,
    pay_token = replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),
    allow_card = allow_card and card_ok,
    allow_bank = allow_bank and bank_ok,
    auto_collect = auto and total_cents > 0,
    updated_at = now()
  where id = inv.id returning * into inv;
  if has_merchant and not (inv.allow_card or inv.allow_bank) then raise exception 'no_payment_methods'; end if;
  if inv.auto_collect then
    update public.billing_invoices set next_attempt_at = greatest(inv.due_on::timestamptz, now()) where id = inv.id returning * into inv;
  end if;
  if has_merchant then
    update public.billing_merchants set next_number = n + 1, updated_at = now() where stable_id = p_stable;
  end if;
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

notify pgrst, 'reload schema';
commit;
