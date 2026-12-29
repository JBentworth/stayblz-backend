-- Short pay links: lookup accepts 22-character tokens (128 bits) and existing
-- 64-character hex links. Send still writes a 64-character token so the
-- currently deployed API keeps working if this migration lands first. The new
-- API swaps in a short token after send, once this migration is present.
-- Preview reads return the barn name only and do not change the invoice.
-- Additive. Not applied by deploy. Undo: migrations/202701010006_short_pay_links.down.sql

begin;

create or replace function public.billing_pay_token_ok(p_token text) returns boolean
language sql immutable set search_path = '' as $$
  select p_token ~ '^[0-9a-f]{64}$' or p_token ~ '^[A-Za-z0-9_-]{22}$';
$$;

-- 16 random bytes as unpadded base64url (22 characters, 128 bits).
create or replace function public.billing_new_pay_token() returns text
language sql volatile set search_path = '' as $$
  select translate(rtrim(encode(decode(replace(gen_random_uuid()::text, '-', ''), 'hex'), 'base64'), '='), '+/', '-_');
$$;

create or replace function public.billing_by_token(p_token text) returns jsonb
language sql stable security definer set search_path = '' as $$
  select (select (public.billing_invoice_json(i, true) - 'accountId' - 'clientId' - 'target' - 'autoCollect' - 'attempts' - 'nextAttemptAt')
      || jsonb_build_object('payments', coalesce((select jsonb_agg(jsonb_build_object('id', p.id, 'amount', p.amount_cents,
           'channel', p.channel, 'method', p.method - 'ref', 'status', p.status, 'refunded', p.amount_refunded_cents,
           'createdAt', p.created_at, 'failureMessage', p.failure_message) order by p.created_at desc)
           from public.billing_payments p where p.invoice_id = i.id and p.status <> 'pending'), '[]'))
    from public.billing_invoices i
    where public.billing_pay_token_ok(p_token) and i.pay_token = p_token and i.status in ('open', 'paid'))
$$;

-- Barn name only. Used by link previews. Read-only: no viewed stamp, no events.
create or replace function public.billing_pay_preview(p_token text) returns jsonb
language sql stable security definer set search_path = '' as $$
  select (select jsonb_build_object(
      'barnName', coalesce(
        nullif(btrim(m.legal_name), ''),
        nullif(btrim(s.name), ''),
        'a barn'
      )
    )
    from public.billing_invoices i
    left join public.member_stables s on s.id = i.stable_id
    left join public.billing_merchants m on m.stable_id = i.stable_id
    where public.billing_pay_token_ok(p_token) and i.pay_token = p_token and i.status in ('open', 'paid'))
$$;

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

do $$
declare f record;
begin
  for f in select p.oid::regprocedure as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and p.proname in ('billing_pay_token_ok', 'billing_new_pay_token', 'billing_by_token', 'billing_pay_preview') loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    execute format('grant execute on function %s to service_role', f.sig);
  end loop;
end $$;

notify pgrst, 'reload schema';
commit;
