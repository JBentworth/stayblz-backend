-- Keep a previously shared 64-character pay link working after the barn is
-- given a short 22-character link for the same invoice.
-- Additive. Does not rewrite existing pay_token values. The currently deployed
-- API still looks up pay_token only, so applying this file first leaves every
-- current link working. The new API writes the short token into pay_token and
-- moves the old 64-character token into pay_token_legacy.
-- Not applied by deploy. Undo: migrations/202701070001_legacy_pay_token.down.sql

begin;

alter table public.billing_invoices
  add column if not exists pay_token_legacy text;

create unique index if not exists billing_invoices_pay_token_legacy
  on public.billing_invoices (pay_token_legacy)
  where pay_token_legacy is not null;

alter table public.billing_invoices
  drop constraint if exists billing_invoices_pay_token_legacy_format;
alter table public.billing_invoices
  add constraint billing_invoices_pay_token_legacy_format
  check (pay_token_legacy is null or pay_token_legacy ~ '^[0-9a-f]{64}$');

-- Prefer the current pay_token, then the previously shared legacy token.
create or replace function public.billing_by_token(p_token text) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(
    (select (public.billing_invoice_json(i, true) - 'accountId' - 'clientId' - 'target' - 'autoCollect' - 'attempts' - 'nextAttemptAt')
        || jsonb_build_object('payments', coalesce((select jsonb_agg(jsonb_build_object('id', p.id, 'amount', p.amount_cents,
             'channel', p.channel, 'method', p.method - 'ref', 'status', p.status, 'refunded', p.amount_refunded_cents,
             'createdAt', p.created_at, 'failureMessage', p.failure_message) order by p.created_at desc)
             from public.billing_payments p where p.invoice_id = i.id and p.status <> 'pending'), '[]'))
      from public.billing_invoices i
      where public.billing_pay_token_ok(p_token) and i.pay_token = p_token and i.status in ('open', 'paid')),
    (select (public.billing_invoice_json(i, true) - 'accountId' - 'clientId' - 'target' - 'autoCollect' - 'attempts' - 'nextAttemptAt')
        || jsonb_build_object('payments', coalesce((select jsonb_agg(jsonb_build_object('id', p.id, 'amount', p.amount_cents,
             'channel', p.channel, 'method', p.method - 'ref', 'status', p.status, 'refunded', p.amount_refunded_cents,
             'createdAt', p.created_at, 'failureMessage', p.failure_message) order by p.created_at desc)
             from public.billing_payments p where p.invoice_id = i.id and p.status <> 'pending'), '[]'))
      from public.billing_invoices i
      where public.billing_pay_token_ok(p_token) and i.pay_token_legacy = p_token and i.status in ('open', 'paid'))
  )
$$;

create or replace function public.billing_pay_preview(p_token text) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(
    (select jsonb_build_object(
        'barnName', coalesce(
          nullif(btrim(m.legal_name), ''),
          nullif(btrim(s.name), ''),
          'a barn'
        )
      )
      from public.billing_invoices i
      left join public.member_stables s on s.id = i.stable_id
      left join public.billing_merchants m on m.stable_id = i.stable_id
      where public.billing_pay_token_ok(p_token) and i.pay_token = p_token and i.status in ('open', 'paid')),
    (select jsonb_build_object(
        'barnName', coalesce(
          nullif(btrim(m.legal_name), ''),
          nullif(btrim(s.name), ''),
          'a barn'
        )
      )
      from public.billing_invoices i
      left join public.member_stables s on s.id = i.stable_id
      left join public.billing_merchants m on m.stable_id = i.stable_id
      where public.billing_pay_token_ok(p_token) and i.pay_token_legacy = p_token and i.status in ('open', 'paid'))
  )
$$;

create or replace function public.billing_pay_token_cross_unique() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.pay_token is not null and exists (
    select 1 from public.billing_invoices o
     where o.id is distinct from new.id
       and (o.pay_token = new.pay_token or o.pay_token_legacy = new.pay_token)
  ) then
    raise unique_violation using constraint = 'billing_invoices_pay_token_key';
  end if;
  if new.pay_token_legacy is not null and exists (
    select 1 from public.billing_invoices o
     where o.id is distinct from new.id
       and (o.pay_token = new.pay_token_legacy or o.pay_token_legacy = new.pay_token_legacy)
  ) then
    raise unique_violation using constraint = 'billing_invoices_pay_token_legacy';
  end if;
  if new.pay_token is not null and new.pay_token = new.pay_token_legacy then
    raise unique_violation using constraint = 'billing_invoices_pay_token_legacy';
  end if;
  return new;
end $$;

drop trigger if exists billing_invoices_pay_token_cross_unique on public.billing_invoices;
create trigger billing_invoices_pay_token_cross_unique
  before insert or update of pay_token, pay_token_legacy on public.billing_invoices
  for each row execute function public.billing_pay_token_cross_unique();

-- Cancelling an invoice still drops every pay link for that bill.
create or replace function public.billing_invoice_void(p_stable uuid, p_invoice uuid, p_actor uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare inv public.billing_invoices;
begin
  select * into inv from public.billing_invoices where id = p_invoice and stable_id = p_stable for update;
  if not found then raise exception 'invoice_not_found'; end if;
  if inv.status = 'draft' then
    perform public.billing_release_charges(inv.id);
    delete from public.billing_invoices where id = inv.id;
    return jsonb_build_object('deleted', true);
  end if;
  if inv.status <> 'open' then raise exception 'invoice_not_voidable'; end if;
  if inv.amount_paid_cents > 0 then raise exception 'has_payments'; end if;
  if exists (select 1 from public.billing_payments where invoice_id = inv.id and status in ('pending', 'processing')) then
    raise exception 'payment_in_progress';
  end if;
  update public.billing_invoices set status = 'void', voided_at = now(), auto_collect = false, next_attempt_at = null,
    pay_token = null, pay_token_legacy = null, updated_at = now() where id = inv.id returning * into inv;
  perform public.billing_release_charges(inv.id);
  perform public.billing_event(p_actor, inv.account_id, p_stable, inv.id, null, 'invoice.voided', jsonb_build_object('number', inv.number));
  return jsonb_build_object('invoice', public.billing_invoice_json(inv, true));
end $$;

do $$
declare f record;
begin
  for f in select p.oid::regprocedure as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and p.proname in ('billing_by_token', 'billing_pay_preview', 'billing_invoice_void') loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    execute format('grant execute on function %s to service_role', f.sig);
  end loop;
end $$;

notify pgrst, 'reload schema';
commit;
