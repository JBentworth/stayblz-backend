-- Undoes 202612140004_billing_dispute_retries.sql: puts back the 202612120004 forms of billing_dispute_transfer_next
-- and billing_dispute_transfer_finish, and drops the five-argument finish. Apply it only with approval, and only after
-- the API that calls the five-argument finish is no longer deployed. Moves already recorded stay as they are.

begin;

create or replace function public.billing_dispute_transfer_next(p_dispute uuid, p_provider text, p_test boolean)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare d public.billing_disputes; t public.billing_dispute_transfers; open_move boolean; merchant text; payment_ref text;
  gap bigint;
begin
  select * into d from public.billing_disputes where id = p_dispute for update;
  if not found or d.stable_id is null then return jsonb_build_object('skipped', 'not_a_stable_dispute'); end if;
  if d.provider <> p_provider or d.test <> p_test then return jsonb_build_object('skipped', 'other_processor'); end if;
  select m.account_ref into merchant from public.billing_merchants m
   where m.stable_id = d.stable_id and m.provider = d.provider and m.test = d.test;
  if merchant is null then return jsonb_build_object('skipped', 'no_account'); end if;
  select p.provider_ref into payment_ref from public.billing_payments p where p.id = d.payment_id;

  select * into t from public.billing_dispute_transfers
   where dispute_id = d.id and status in ('pending', 'declined') for update;
  open_move := found;
  if open_move and t.status = 'declined' then
    -- Refused, so nothing is on its way: replace it if the books changed since, otherwise wait out its hour.
    gap := public.billing_dispute_transfer_gap(d.id);
    if gap <> (case when t.direction = 'recover' then t.amount_cents else -t.amount_cents end) then
      update public.billing_dispute_transfers set status = 'cancelled', check_after = null, finished_at = now()
       where id = t.id;
      open_move := false;
    elsif t.check_after is not null and t.check_after > now() then
      return jsonb_build_object('skipped', 'not_yet');
    end if;
  elsif open_move and t.check_after is not null and t.check_after > now() then
    return jsonb_build_object('skipped', 'not_yet'); -- being sent right now
  end if;
  if not open_move then
    gap := public.billing_dispute_transfer_gap(d.id);
    if gap = 0 then return jsonb_build_object('skipped', 'in_step'); end if;
    insert into public.billing_dispute_transfers (dispute_id, stable_id, provider, test, direction, amount_cents)
      values (d.id, d.stable_id, d.provider, d.test, case when gap > 0 then 'recover' else 'return' end, abs(gap))
      returning * into t;
  end if;
  update public.billing_dispute_transfers set status = 'pending', attempts = attempts + 1,
    check_after = now() + interval '5 minutes'
   where id = t.id returning * into t;
  return jsonb_build_object(
    'transfer', jsonb_build_object('id', t.id, 'direction', t.direction, 'amount', t.amount_cents, 'attempts', t.attempts),
    'merchantRef', merchant, 'paymentRef', payment_ref, 'disputeId', d.id, 'stableId', d.stable_id);
end $$;

-- The processor's answer to a move. The same answer twice changes nothing; a finished move never changes again.
create or replace function public.billing_dispute_transfer_finish(p_transfer uuid, p_ok boolean, p_ref text, p_message text)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare t public.billing_dispute_transfers; d public.billing_disputes; first_decline boolean := false;
begin
  select * into t from public.billing_dispute_transfers where id = p_transfer for update;
  if not found then raise exception 'transfer_not_found'; end if;
  -- A move the processor made is recorded as done even if it had been set aside meanwhile (the money did move, and the
  -- gap then works out any correction).
  if t.status = 'done' or (t.status = 'cancelled' and not coalesce(p_ok, false)) then
    return jsonb_build_object('status', t.status, 'direction', t.direction, 'amount', t.amount_cents, 'already', true,
      'firstDecline', false);
  end if;
  if coalesce(p_ok, false) then
    update public.billing_dispute_transfers set status = 'done',
      provider_ref = case when length(p_ref) >= 3 then left(p_ref, 200) end, failure_message = null, check_after = null,
      finished_at = now()
     where id = t.id returning * into t;
  else
    first_decline := t.failure_message is null;
    update public.billing_dispute_transfers set status = 'declined',
      failure_message = left(coalesce(nullif(p_message, ''), 'Refused by the processor.'), 300),
      check_after = now() + interval '1 hour'
     where id = t.id returning * into t;
  end if;
  select * into d from public.billing_disputes where id = t.dispute_id;
  perform public.billing_event(null, null, t.stable_id, d.invoice_id, d.payment_id,
    case when t.status = 'declined' then 'dispute.transfer_declined'
         when t.direction = 'recover' then 'dispute.recovered' else 'dispute.returned' end,
    jsonb_build_object('amount', t.amount_cents, 'direction', t.direction, 'attempts', t.attempts));
  return jsonb_build_object('status', t.status, 'direction', t.direction, 'amount', t.amount_cents,
    'firstDecline', first_decline);
end $$;


drop function if exists public.billing_dispute_transfer_finish(uuid, boolean, text, text, bigint);

revoke all on function public.billing_dispute_transfer_next(uuid, text, boolean) from public, anon, authenticated;
grant execute on function public.billing_dispute_transfer_next(uuid, text, boolean) to service_role;
revoke all on function public.billing_dispute_transfer_finish(uuid, boolean, text, text) from public, anon, authenticated;
grant execute on function public.billing_dispute_transfer_finish(uuid, boolean, text, text) to service_role;

notify pgrst, 'reload schema';
commit;
