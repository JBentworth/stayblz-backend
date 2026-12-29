-- Short pay links: lookup accepts 22-character tokens (128 bits) and existing
-- 64-character hex links. billing_invoice_send is left unchanged and still
-- writes a 64-character token so the currently deployed API keeps working if
-- this migration lands first. The new API swaps in a short token after send,
-- once this migration is present. Preview reads return the barn name only and
-- do not change the invoice.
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
