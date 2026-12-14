-- LOCAL until a release is approved. Number 202612120004 is reserved for it. Needs only the billing migrations
-- (202611210002_billing.sql, 202612030001_billing_processor_ready.sql). Apply it BEFORE the server uses a processor
-- that moves dispute money (BILLING_PROVIDER=stripe): only then does the API call billing_dispute_transfer_next /
-- _finish / _claim, so the backend is safe on live without it. Runs once, in one transaction. Adds one table, one
-- index and four functions; changes and removes nothing.
--
-- Disputes on a stable's payment when the processor takes the money from Stayblz's own balance (Stripe destination
-- charges). Stayblz's books already take the disputed amount and the dispute fee from the stable's balance, and give
-- them back if the dispute is won (billing_dispute_update). This keeps the stable's processor account in step with
-- the books: the money moves from the stable's account to Stayblz's when the books take it, and back when they give it.
--
-- Each move is one row; its id is the processor's idempotency key. A move is worked out from the books, never from the
-- event that caused it: gap = what the books took from the stable for this dispute, less what has already moved. So
-- events in any order, events twice, and moves that were refused all end with the processor matching the books, and
-- nothing ever moves more than the books say.
--
-- RLS on, no browser grants, functions for the service role only (same as 202611210002_billing.sql).

begin;

create table public.billing_dispute_transfers (
  id uuid primary key default gen_random_uuid(),
  dispute_id uuid not null references public.billing_disputes(id),
  stable_id uuid not null,
  provider text not null check (provider ~ '^[a-z][a-z0-9_]{1,30}$'),
  test boolean not null,
  -- recover = from the stable's processor account to Stayblz's; return = back to the stable's account.
  direction text not null check (direction in ('recover', 'return')),
  amount_cents bigint not null check (amount_cents > 0),
  -- pending   = being sent, or sent without an answer: sent again with the same key until the processor answers.
  -- declined  = the processor said no (e.g. not enough money on the paying side) and nothing is on its way: tried
  --             again an hour later, or replaced at once if the books change first.
  -- done      = moved.
  -- cancelled = declined, then replaced because the books changed. Nothing moved.
  status text not null default 'pending' check (status in ('pending', 'declined', 'done', 'cancelled')),
  provider_ref text check (provider_ref is null or length(provider_ref) between 3 and 200),
  failure_message text check (failure_message is null or length(failure_message) <= 300),
  attempts integer not null default 0 check (attempts >= 0),
  -- pending: a 5-minute lease while it's being sent. declined: not tried again before this (an hour after the refusal).
  check_after timestamptz,
  created_at timestamptz not null default now(),
  finished_at timestamptz
);
-- One move in flight per dispute.
create unique index billing_dispute_transfers_open on public.billing_dispute_transfers (dispute_id)
  where status in ('pending', 'declined');
create index billing_dispute_transfers_dispute on public.billing_dispute_transfers (dispute_id);
-- The books for one dispute (the gap below reads them).
create index if not exists billing_ledger_dispute on public.billing_ledger (dispute_id) where dispute_id is not null;

alter table public.billing_dispute_transfers enable row level security;
revoke all on public.billing_dispute_transfers from public, anon, authenticated;
grant select, insert, update, delete on public.billing_dispute_transfers to service_role;

-- What the books took from the stable for this dispute (positive), less what has already moved. Positive = still to
-- recover from the stable's account; negative = still to give back to it; 0 = in step.
create or replace function public.billing_dispute_transfer_gap(p_dispute uuid) returns bigint
language sql stable set search_path = '' as $$
  select -coalesce((select sum(l.amount_cents) from public.billing_ledger l
                     where l.dispute_id = p_dispute and l.holder = 'stable'), 0)::bigint
         - coalesce((select sum(case when t.direction = 'recover' then t.amount_cents else -t.amount_cents end)
                       from public.billing_dispute_transfers t
                      where t.dispute_id = p_dispute and t.status = 'done'), 0)::bigint
$$;

-- The next move for a dispute, marked pending and leased for 5 minutes while the API sends it. A move sent without an
-- answer is sent again as it is (same key) until the processor answers; a refused one is replaced at once when the
-- books have changed since, otherwise tried again after its hour. Only for the processor and mode that made the
-- dispute, and only while the stable's account is still that one.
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

-- Disputes whose stable's processor account isn't in step with the books yet, for the schedule (every minute).
-- No lease here: billing_dispute_transfer_next locks the dispute and leases its move.
create or replace function public.billing_dispute_transfer_claim(p_provider text, p_test boolean, p_limit integer)
returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(x.id), '[]'::jsonb) from (
    select d.id from public.billing_disputes d
      join public.billing_merchants m on m.stable_id = d.stable_id and m.provider = d.provider and m.test = d.test
     where d.stable_id is not null and d.provider = p_provider and d.test = p_test and d.funds_withdrawn
       and m.account_ref is not null
       and case
             when exists (select 1 from public.billing_dispute_transfers t
                           where t.dispute_id = d.id and t.status in ('pending', 'declined'))
             then exists (select 1 from public.billing_dispute_transfers t
                           where t.dispute_id = d.id and t.status in ('pending', 'declined')
                             and (t.check_after is null or t.check_after <= now()))
             else public.billing_dispute_transfer_gap(d.id) <> 0
           end
     order by d.created_at
     limit least(greatest(coalesce(p_limit, 20), 1), 100)) x
$$;

do $$
declare f text;
begin
  foreach f in array array[
    'public.billing_dispute_transfer_gap(uuid)',
    'public.billing_dispute_transfer_next(uuid, text, boolean)',
    'public.billing_dispute_transfer_finish(uuid, boolean, text, text)',
    'public.billing_dispute_transfer_claim(text, boolean, integer)'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end $$;

notify pgrst, 'reload schema';
commit;
