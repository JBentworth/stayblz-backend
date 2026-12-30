-- Undoes separate QH/TB Challenge programs from 202701070007.
-- Apply only after this API is no longer deployed, and only with approval.
-- Restores a global unique slot_number by placing TB slots after the last QH slot.

begin;

drop index if exists public.challenge_disbursements_breed;
drop index if exists public.challenge_rank_snapshots_breed;
drop index if exists public.challenge_quarterly_payouts_breed;
drop index if exists public.challenge_fee_ledger_breed;
drop index if exists public.challenge_quarterly_payouts_breed_horse;
drop index if exists public.challenge_quarterly_payouts_breed_rank;
drop index if exists public.challenge_stallion_slots_breed_slot;

alter table public.challenge_quarter_locks
  drop constraint if exists challenge_quarter_locks_pkey;

delete from public.challenge_quarter_locks
  where breed = 'TB';

alter table public.challenge_quarter_locks
  drop constraint if exists challenge_quarter_locks_breed_check;
alter table public.challenge_quarter_locks
  drop column if exists breed;

alter table public.challenge_quarter_locks
  add primary key (quarter_id);

update public.challenge_stallion_slots
  set slot_number = slot_number + 100000
  where breed = 'TB'
    and slot_number < 100000;

with qh_max as (
  select coalesce(max(slot_number), 0) as n
  from public.challenge_stallion_slots
  where breed = 'QH'
),
ranked as (
  select
    id,
    row_number() over (order by created_at, slot_number, id) as n
  from public.challenge_stallion_slots
  where breed = 'TB'
)
update public.challenge_stallion_slots s
  set slot_number = qh_max.n + ranked.n
  from ranked, qh_max
  where s.id = ranked.id;

alter table public.challenge_stallion_slots
  drop constraint if exists challenge_stallion_slots_slot_number_key;
alter table public.challenge_stallion_slots
  add constraint challenge_stallion_slots_slot_number_key unique (slot_number);

delete from public.challenge_quarterly_payouts
  where breed = 'TB';

alter table public.challenge_quarterly_payouts
  drop constraint if exists challenge_quarterly_payouts_quarter_id_division_rank_key;
alter table public.challenge_quarterly_payouts
  add constraint challenge_quarterly_payouts_quarter_id_division_rank_key
  unique (quarter_id, division, rank);

alter table public.challenge_disbursements
  drop constraint if exists challenge_disbursements_breed_check;
alter table public.challenge_disbursements
  drop column if exists breed;

alter table public.challenge_rank_snapshots
  drop constraint if exists challenge_rank_snapshots_breed_check;
alter table public.challenge_rank_snapshots
  drop column if exists breed;

alter table public.challenge_quarterly_payouts
  drop constraint if exists challenge_quarterly_payouts_breed_check;
alter table public.challenge_quarterly_payouts
  drop column if exists breed;

alter table public.challenge_fee_ledger
  drop constraint if exists challenge_fee_ledger_breed_check;
alter table public.challenge_fee_ledger
  drop column if exists breed;

notify pgrst, 'reload schema';
commit;
