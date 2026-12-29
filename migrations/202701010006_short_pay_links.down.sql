-- Restores 64-character-only pay-link lookup. Apply only with approval.
-- Short tokens already stored stop resolving. Existing 64-character links keep working.
-- billing_invoice_send is unchanged by the up migration, so it is not rewritten here.

begin;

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

drop function if exists public.billing_pay_preview(text);
drop function if exists public.billing_new_pay_token();
drop function if exists public.billing_pay_token_ok(text);

notify pgrst, 'reload schema';
commit;
