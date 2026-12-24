-- Restore refund books that keep Stayblz's fee. Apply only after the API that refunds the fee is gone.

create or replace function public.billing_refund_finish(p_refund uuid, p_ok boolean, p_ref text, p_message text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare r public.billing_refunds; pay public.billing_payments; inv public.billing_invoices;
begin
  select * into r from public.billing_refunds where id = p_refund for update;
  if not found then raise exception 'refund_not_found'; end if;
  if r.status <> 'pending' then return jsonb_build_object('refund', to_jsonb(r), 'already', true); end if;
  if not p_ok then
    update public.billing_refunds set status = 'failed', failure_message = left(p_message, 300), provider_ref = p_ref, finished_at = now()
      where id = r.id returning * into r;
    return jsonb_build_object('refund', to_jsonb(r));
  end if;
  select * into pay from public.billing_payments where id = r.payment_id for update;
  update public.billing_payments set amount_refunded_cents = amount_refunded_cents + r.amount_cents where id = pay.id returning * into pay;
  update public.billing_invoices set amount_refunded_cents = amount_refunded_cents + r.amount_cents, updated_at = now()
    where id = r.invoice_id returning * into inv;
  update public.billing_refunds set status = 'succeeded', provider_ref = p_ref, finished_at = now() where id = r.id returning * into r;
  -- The card/bank money goes back out. Stayblz's fee isn't returned (the processor keeps its cost too).
  if pay.channel <> 'offline' then
    if pay.stable_id is not null then
      insert into public.billing_ledger (holder, stable_id, entry, amount_cents, invoice_id, payment_id, refund_id, test)
        values ('stable', pay.stable_id, 'refund', -r.amount_cents, r.invoice_id, pay.id, r.id, pay.test);
    else
      insert into public.billing_ledger (holder, entry, amount_cents, invoice_id, payment_id, refund_id, test)
        values ('platform', 'refund', -r.amount_cents, r.invoice_id, pay.id, r.id, pay.test);
    end if;
  end if;
  perform public.billing_event(r.created_by, pay.account_id, pay.stable_id, r.invoice_id, pay.id, 'payment.refunded',
    jsonb_build_object('amount', r.amount_cents, 'reason', r.reason));
  return jsonb_build_object('refund', to_jsonb(r), 'payment', public.billing_payment_json(pay),
    'invoice', public.billing_invoice_json(inv, false));
end $$;

create or replace function public.billing_refund_update(p_provider text, p_ref text, p_ok boolean, p_message text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare r public.billing_refunds; pay public.billing_payments;
begin
  select * into r from public.billing_refunds where provider = p_provider and provider_ref = p_ref for update;
  if not found then return jsonb_build_object('skipped', 'unknown_refund'); end if;
  if r.status = 'pending' then
    return public.billing_refund_finish(r.id, p_ok, p_ref, p_message);
  end if;
  if r.status = 'succeeded' and not p_ok then
    select * into pay from public.billing_payments where id = r.payment_id for update;
    update public.billing_payments set amount_refunded_cents = greatest(0, amount_refunded_cents - r.amount_cents) where id = pay.id;
    update public.billing_invoices set amount_refunded_cents = greatest(0, amount_refunded_cents - r.amount_cents), updated_at = now()
     where id = r.invoice_id;
    update public.billing_refunds set status = 'failed', failure_message = left(coalesce(p_message, 'The refund was returned.'), 300),
      finished_at = now() where id = r.id returning * into r;
    if pay.channel <> 'offline' then
      if pay.stable_id is not null then
        insert into public.billing_ledger (holder, stable_id, entry, amount_cents, invoice_id, payment_id, refund_id, test)
          values ('stable', pay.stable_id, 'refund_reversal', r.amount_cents, r.invoice_id, pay.id, r.id, pay.test);
      else
        insert into public.billing_ledger (holder, entry, amount_cents, invoice_id, payment_id, refund_id, test)
          values ('platform', 'refund_reversal', r.amount_cents, r.invoice_id, pay.id, r.id, pay.test);
      end if;
    end if;
    perform public.billing_event(null, pay.account_id, pay.stable_id, r.invoice_id, pay.id, 'refund.returned',
      jsonb_build_object('amount', r.amount_cents));
    return jsonb_build_object('refund', to_jsonb(r), 'returned', true, 'stableId', pay.stable_id, 'accountId', pay.account_id,
      'invoiceId', r.invoice_id);
  end if;
  return jsonb_build_object('refund', to_jsonb(r), 'already', true);
end $$;
