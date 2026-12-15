-- LOCAL until a release is approved. Number 202612140004 is reserved for it. Apply it right after
-- 202612120004_billing_dispute_transfers.sql, and like that one BEFORE the server uses a processor that moves dispute
-- money (BILLING_PROVIDER=stripe). Runs once, in one transaction. Replaces two functions and adds one; no table changes,
-- nothing removed. Undo: 202612140004_billing_dispute_retries.down.sql.
--
-- Dispute moves, tried again properly:
--   - A refused move is tried again as a NEW move (a new row, so a new idempotency key). Processors answer a key they
--     have seen with their first answer (Stripe keeps it for at least 24 hours), so the same key an hour later would
--     only repeat the refusal. The refused row is cancelled when its replacement is made (nothing moved under it).
--   - A move can go through in part: the processor moves one piece per try and says how much (e.g. Stripe: the
--     payment's transfer as far as it goes, then the rest from the stable's balance). The row is recorded as done with
--     that amount, and the gap (from the books) makes the next move for the rest. So a piece that went through is never
--     sent again, whatever happens to the rest.
--   - Admins are told once while a dispute's money is stuck (per direction), not once per try. They are told again only
--     after something has moved since.
-- A move sent without an answer is still sent again with the same key (it may have gone through).

begin;

-- The next move for a dispute, marked pending and leased for 5 minutes while the API sends it. Same as in
-- 202612120004, except that a refused move is never sent again: after its hour (or at once, if the books changed) it
-- is cancelled and a new move with a new key takes its place.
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
    -- Refused, so nothing moved under it. Wait out its hour unless the books changed since; then a new move.
    gap := public.billing_dispute_transfer_gap(d.id);
    if gap = (case when t.direction = 'recover' then t.amount_cents else -t.amount_cents end)
       and t.check_after is not null and t.check_after > now() then
      return jsonb_build_object('skipped', 'not_yet');
    end if;
    update public.billing_dispute_transfers set status = 'cancelled', check_after = null, finished_at = now()
     where id = t.id;
    open_move := false;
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

-- The processor's answer to a move. p_amount = how much it moved (null = all of it); it may be less than the move,
-- and the rest is then a new move. The same answer twice changes nothing; a finished move never changes again.
create or replace function public.billing_dispute_transfer_finish(p_transfer uuid, p_ok boolean, p_ref text, p_message text,
  p_amount bigint)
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
    if p_amount is not null and (p_amount < 1 or p_amount > t.amount_cents) then raise exception 'invalid_amount'; end if;
    update public.billing_dispute_transfers set status = 'done', amount_cents = coalesce(p_amount, amount_cents),
      provider_ref = case when length(p_ref) >= 3 then left(p_ref, 200) end, failure_message = null, check_after = null,
      finished_at = now()
     where id = t.id returning * into t;
  else
    -- Admins are told once while it's stuck: not if this move was refused already, or if it replaced a move the same
    -- way that was refused (that one was cancelled in the same step that made this one, so at the same moment). A move
    -- that follows money that moved is told again.
    first_decline := t.failure_message is null and not exists (
      select 1 from public.billing_dispute_transfers x
       where x.dispute_id = t.dispute_id and x.direction = t.direction and x.status = 'cancelled'
         and x.failure_message is not null and x.finished_at = t.created_at);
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

-- The 202612120004 form (no amount = all of it), kept for an API that still calls it.
create or replace function public.billing_dispute_transfer_finish(p_transfer uuid, p_ok boolean, p_ref text, p_message text)
returns jsonb
language sql security definer set search_path = '' as $$
  select public.billing_dispute_transfer_finish(p_transfer, p_ok, p_ref, p_message, null::bigint)
$$;

do $$
declare f text;
begin
  foreach f in array array[
    'public.billing_dispute_transfer_next(uuid, text, boolean)',
    'public.billing_dispute_transfer_finish(uuid, boolean, text, text, bigint)',
    'public.billing_dispute_transfer_finish(uuid, boolean, text, text)'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end $$;

notify pgrst, 'reload schema';
commit;
