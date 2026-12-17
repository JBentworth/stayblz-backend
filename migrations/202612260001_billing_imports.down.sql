-- Removes imported-invoice columns and the import functions. Invoices already imported stay,
-- with their numbers, lines, and recorded payments. Their source, original number, and reminder
-- flag are dropped. Run this only after the import routes are no longer deployed.

drop function if exists public.billing_import_release(uuid, uuid, uuid[], text);
drop function if exists public.billing_import_invoices(uuid, uuid, jsonb);
drop function if exists public.billing_import_clients(uuid, uuid, jsonb);

create or replace function public.billing_invoice_json(i public.billing_invoices, p_lines boolean default true) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'id', i.id, 'number', i.number, 'issuer', i.issuer, 'kind', i.kind, 'status', i.status,
    'stableId', i.stable_id,
    'stableName', public.billing_stable_name(i.stable_id),
    'from', case when i.issuer = 'stable' then coalesce(
                   (select jsonb_build_object('name', m.legal_name, 'email', m.email, 'phone', m.phone)
                      from public.billing_merchants m where m.stable_id = i.stable_id),
                   (select d.bill_from from public.deleted_stables d where d.id = i.stable_id))
                 else jsonb_build_object('name', 'Stayblz', 'email', '', 'phone', '') end,
    'billTo', i.bill_to, 'clientId', i.client_id, 'accountId', i.account_id,
    'subscriptionId', i.subscription_id, 'catalogId', i.catalog_id, 'target', i.target,
    'currency', i.currency, 'subtotal', i.subtotal_cents, 'discount', i.discount_cents, 'couponCode', i.coupon_code,
    'taxRateBps', i.tax_rate_bps, 'tax', i.tax_cents, 'total', i.total_cents,
    'paid', i.amount_paid_cents, 'refunded', i.amount_refunded_cents,
    'due', case when i.status = 'open' then greatest(i.total_cents - i.amount_paid_cents, 0) else 0 end,
    'allowCard', i.allow_card, 'allowBank', i.allow_bank, 'memo', i.memo,
    'dueOn', i.due_on, 'issuedAt', i.issued_at, 'paidAt', i.paid_at, 'voidedAt', i.voided_at,
    'periodStart', i.period_start, 'periodEnd', i.period_end,
    'autoCollect', i.auto_collect, 'attempts', i.attempts, 'nextAttemptAt', i.next_attempt_at,
    'inFlight', exists (select 1 from public.billing_payments p where p.invoice_id = i.id and p.status in ('pending', 'processing')),
    'test', coalesce((select bool_or(p.test) from public.billing_payments p
                       where p.invoice_id = i.id and p.channel <> 'offline' and p.status = 'succeeded'),
                     (select s.mode = 'test' from public.billing_settings s where s.id)),
    'createdAt', i.created_at, 'updatedAt', i.updated_at,
    'lines', case when p_lines then coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', l.id, 'category', l.category, 'description', l.description, 'quantity', l.quantity, 'unit', l.unit_cents,
        'shareBps', l.share_bps, 'taxable', l.taxable, 'amount', l.amount_cents, 'horseId', l.horse_id,
        'horseName', l.horse_name, 'serviceOn', l.service_on, 'chargeId', l.charge_id) order by l.position)
      from public.billing_invoice_lines l where l.invoice_id = i.id), '[]') end)
$$;

drop function if exists public.billing_stable_invoices(uuid, text, uuid, integer, timestamptz, text);
create function public.billing_stable_invoices(p_stable uuid, p_status text, p_client uuid, p_limit integer, p_before timestamptz)
returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(public.billing_invoice_json(i, false) order by i.created_at desc), '[]')
  from public.billing_invoices i
  where i.id in (select x.id from public.billing_invoices x
     where x.stable_id = p_stable
       and (p_status is null or p_status = '' or x.status = p_status
            or (p_status = 'overdue' and x.status = 'open' and x.due_on < now()::date))
       and (p_client is null or x.client_id = p_client)
       and (p_before is null or x.created_at < p_before)
     order by x.created_at desc limit least(greatest(coalesce(p_limit, 50), 1), 200))
$$;

drop index if exists public.billing_invoices_external;
alter table public.billing_invoices
  drop column if exists reminders_on,
  drop column if exists external_number,
  drop column if exists source;
