-- Barn Office bad-debt write-off. Apply after 202611210002 and 202612030001.
-- Adds written_off_at / write_off_reason on billing_invoices and billing_invoice_write_off.
-- status already allows 'uncollectible'. Deploy does not apply this file. Safe to re-run. Removes no data.
begin;

alter table public.billing_invoices
  add column if not exists written_off_at timestamptz,
  add column if not exists write_off_reason text;

alter table public.billing_invoices
  drop constraint if exists billing_invoices_write_off_reason_len;
alter table public.billing_invoices
  add constraint billing_invoices_write_off_reason_len
  check (write_off_reason is null or char_length(write_off_reason) <= 500);

-- Same invoice JSON as 202612030001, plus writtenOffAt / writeOffReason (null when unset).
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
    'writtenOffAt', i.written_off_at, 'writeOffReason', i.write_off_reason,
    'periodStart', i.period_start, 'periodEnd', i.period_end,
    'autoCollect', i.auto_collect, 'attempts', i.attempts, 'nextAttemptAt', i.next_attempt_at,
    'inFlight', exists (select 1 from public.billing_payments p where p.invoice_id = i.id and p.status in ('pending', 'processing')),
    -- Paid with test money (or, before any money came in, made while billing is in test mode). Was always true.
    -- Only payments that went through count: a failed test attempt doesn't make a real receipt "test".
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

-- Open invoice with an unpaid balance: mark uncollectible for tax / accounting. Charges stay billed.
-- Mirrors billing_invoice_void: lock by stable_id + id, service-role only, tenant isolated.
create or replace function public.billing_invoice_write_off(p_stable uuid, p_invoice uuid, p_actor uuid, p_reason text default '')
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare inv public.billing_invoices; reason text;
begin
  select * into inv from public.billing_invoices where id = p_invoice and stable_id = p_stable for update;
  if not found then raise exception 'invoice_not_found'; end if;
  if inv.status = 'draft' then raise exception 'invoice_is_draft'; end if;
  if inv.status = 'paid' then raise exception 'invoice_already_paid'; end if;
  if inv.status = 'void' then raise exception 'invoice_already_void'; end if;
  if inv.status = 'uncollectible' then raise exception 'invoice_already_written_off'; end if;
  if inv.status <> 'open' then raise exception 'invoice_not_writeable'; end if;
  if greatest(inv.total_cents - inv.amount_paid_cents, 0) <= 0 then raise exception 'invoice_no_balance'; end if;
  if exists (select 1 from public.billing_payments where invoice_id = inv.id and status in ('pending', 'processing')) then
    raise exception 'payment_in_progress';
  end if;
  reason := left(coalesce(nullif(trim(p_reason), ''), ''), 500);
  update public.billing_invoices set
    status = 'uncollectible',
    written_off_at = now(),
    write_off_reason = reason,
    auto_collect = false,
    next_attempt_at = null,
    pay_token = null,
    updated_at = now()
  where id = inv.id returning * into inv;
  perform public.billing_event(p_actor, inv.account_id, p_stable, inv.id, null, 'invoice.written_off',
    jsonb_build_object('reason', reason, 'number', inv.number));
  return jsonb_build_object('invoice', public.billing_invoice_json(inv, true));
end $$;

revoke all on function public.billing_invoice_json(public.billing_invoices, boolean) from public, anon, authenticated;
grant execute on function public.billing_invoice_json(public.billing_invoices, boolean) to service_role;
revoke all on function public.billing_invoice_write_off(uuid, uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.billing_invoice_write_off(uuid, uuid, uuid, text) to service_role;

notify pgrst, 'reload schema';
commit;
