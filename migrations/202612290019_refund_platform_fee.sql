-- Return Stayblz's platform fee in proportion when a barn payment is refunded.
-- Stripe does the same with refund_application_fee. Not applied by deploy.
-- The fee comes back as a positive `fee` row for the barn and a negative `fee_income` row for Stayblz,
-- so the barn's fee total (the negated sum of `fee` rows) falls by the amount returned.

create or replace function public.billing_refund_finish(p_refund uuid, p_ok boolean, p_ref text, p_message text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare r public.billing_refunds; pay public.billing_payments; inv public.billing_invoices;
  returned bigint; fee_back bigint;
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
  -- The card/bank money goes back out. Stayblz's fee comes back in proportion to this refund.
  if pay.channel <> 'offline' then
    if pay.stable_id is not null then
      insert into public.billing_ledger (holder, stable_id, entry, amount_cents, invoice_id, payment_id, refund_id, test)
        values ('stable', pay.stable_id, 'refund', -r.amount_cents, r.invoice_id, pay.id, r.id, pay.test);
      select coalesce(sum(amount_cents), 0) into returned
        from public.billing_ledger
        where payment_id = pay.id and holder = 'stable' and entry = 'fee' and amount_cents > 0;
      -- Only the Stayblz platform fee comes back. The card processing fee stays, because Stripe keeps its fee.
      if pay.amount_cents > 0 and pay.fee_cents > returned then
        if pay.amount_refunded_cents >= pay.amount_cents then
          fee_back := least(pay.fee_cents - returned, pay.fee_cents);
        else
          fee_back := least(pay.fee_cents - returned, (pay.fee_cents * r.amount_cents + pay.amount_cents / 2) / pay.amount_cents);
        end if;
        if fee_back > 0 then
          insert into public.billing_ledger (holder, stable_id, entry, amount_cents, invoice_id, payment_id, refund_id, test)
            values ('stable', pay.stable_id, 'fee', fee_back, r.invoice_id, pay.id, r.id, pay.test);
          insert into public.billing_ledger (holder, entry, amount_cents, invoice_id, payment_id, refund_id, test)
            values ('platform', 'fee_income', -fee_back, r.invoice_id, pay.id, r.id, pay.test);
        end if;
      end if;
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

-- A refund that succeeded and later failed puts the money, and any fee returned with it, back.
create or replace function public.billing_refund_update(p_provider text, p_ref text, p_ok boolean, p_message text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare r public.billing_refunds; pay public.billing_payments; fee_back bigint;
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
        select coalesce(sum(amount_cents), 0) into fee_back
          from public.billing_ledger
          where refund_id = r.id and holder = 'stable' and entry = 'fee' and amount_cents > 0;
        if fee_back > 0 then
          insert into public.billing_ledger (holder, stable_id, entry, amount_cents, invoice_id, payment_id, refund_id, test)
            values ('stable', pay.stable_id, 'fee', -fee_back, r.invoice_id, pay.id, r.id, pay.test);
          insert into public.billing_ledger (holder, entry, amount_cents, invoice_id, payment_id, refund_id, test)
            values ('platform', 'fee_income', fee_back, r.invoice_id, pay.id, r.id, pay.test);
        end if;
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
