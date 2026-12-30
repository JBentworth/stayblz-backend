-- Undo 202701070001. Restores previously shared 64-character tokens onto
-- pay_token when a short alias was stored, then drops pay_token_legacy.
-- Short aliases handed out after this migration stop working. Short tokens
-- that were the invoice's only token stay, and 202701010006 lookup still
-- accepts them. Apply only with approval.

begin;

drop trigger if exists billing_invoices_pay_token_cross_unique on public.billing_invoices;

-- Put the previously shared long link back as the stored token.
update public.billing_invoices
   set pay_token = pay_token_legacy
 where pay_token_legacy is not null;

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
    pay_token = null, updated_at = now() where id = inv.id returning * into inv;
  perform public.billing_release_charges(inv.id);
  perform public.billing_event(p_actor, inv.account_id, p_stable, inv.id, null, 'invoice.voided', jsonb_build_object('number', inv.number));
  return jsonb_build_object('invoice', public.billing_invoice_json(inv, true));
end $$;

drop function if exists public.billing_pay_token_cross_unique();
alter table public.billing_invoices drop constraint if exists billing_invoices_pay_token_legacy_format;
drop index if exists public.billing_invoices_pay_token_legacy;
alter table public.billing_invoices drop column if exists pay_token_legacy;

notify pgrst, 'reload schema';
commit;
