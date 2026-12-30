-- Supreme Q Racing Challenge: separate Quarter Horse and Thoroughbred programs.
-- Additive. Deploy does not apply this file. Safe to re-run.
-- Rollback: migrations/202701070007_challenge_breed_programs.down.sql
-- Existing rows default to QH. Thoroughbred slot numbers are reassigned inside
-- the TB program so the first 50 TB stallions can take Founding waves.
-- RLS, grants, and existing Challenge tables stay unchanged.

begin;

alter table public.challenge_fee_ledger
  add column if not exists breed text not null default 'QH';
alter table public.challenge_fee_ledger
  drop constraint if exists challenge_fee_ledger_breed_check;
alter table public.challenge_fee_ledger
  add constraint challenge_fee_ledger_breed_check
  check (breed in ('QH', 'TB'));

alter table public.challenge_quarterly_payouts
  add column if not exists breed text not null default 'QH';
alter table public.challenge_quarterly_payouts
  drop constraint if exists challenge_quarterly_payouts_breed_check;
alter table public.challenge_quarterly_payouts
  add constraint challenge_quarterly_payouts_breed_check
  check (breed in ('QH', 'TB'));

alter table public.challenge_rank_snapshots
  add column if not exists breed text not null default 'QH';
alter table public.challenge_rank_snapshots
  drop constraint if exists challenge_rank_snapshots_breed_check;
alter table public.challenge_rank_snapshots
  add constraint challenge_rank_snapshots_breed_check
  check (breed in ('QH', 'TB'));

alter table public.challenge_quarter_locks
  add column if not exists breed text not null default 'QH';
alter table public.challenge_quarter_locks
  drop constraint if exists challenge_quarter_locks_breed_check;
alter table public.challenge_quarter_locks
  add constraint challenge_quarter_locks_breed_check
  check (breed in ('QH', 'TB'));

alter table public.challenge_disbursements
  add column if not exists breed text not null default 'QH';
alter table public.challenge_disbursements
  drop constraint if exists challenge_disbursements_breed_check;
alter table public.challenge_disbursements
  add constraint challenge_disbursements_breed_check
  check (breed in ('QH', 'TB'));

update public.challenge_nominations n
  set breed = s.breed
  from public.challenge_stallion_slots s
  where n.sire_slot_id = s.id
    and n.breed is distinct from s.breed;

update public.challenge_fee_ledger l
  set breed = coalesce(
    (select s.breed from public.challenge_stallion_slots s where s.id = l.stallion_slot_id),
    (select n.breed from public.challenge_nominations n where n.id = l.nomination_id),
    'QH'
  )
  where l.breed is distinct from coalesce(
    (select s.breed from public.challenge_stallion_slots s where s.id = l.stallion_slot_id),
    (select n.breed from public.challenge_nominations n where n.id = l.nomination_id),
    'QH'
  );

update public.challenge_quarterly_payouts p
  set breed = coalesce(
    (select n.breed from public.challenge_nominations n where n.horse_id = p.horse_id),
    'QH'
  )
  where p.breed is distinct from coalesce(
    (select n.breed from public.challenge_nominations n where n.horse_id = p.horse_id),
    'QH'
  );

update public.challenge_rank_snapshots r
  set breed = coalesce(
    (select n.breed from public.challenge_nominations n where n.horse_id = r.horse_id),
    'QH'
  )
  where r.breed is distinct from coalesce(
    (select n.breed from public.challenge_nominations n where n.horse_id = r.horse_id),
    'QH'
  );

update public.challenge_disbursements d
  set breed = coalesce(
    (select p.breed from public.challenge_quarterly_payouts p where p.id = d.payout_id),
    'QH'
  )
  where d.breed is distinct from coalesce(
    (select p.breed from public.challenge_quarterly_payouts p where p.id = d.payout_id),
    'QH'
  );

do $$
declare
  rec record;
begin
  for rec in
    select c.conname
    from pg_constraint c
    where c.conrelid = 'public.challenge_stallion_slots'::regclass
      and c.contype = 'u'
      and pg_get_constraintdef(c.oid) = 'UNIQUE (slot_number)'
  loop
    execute format('alter table public.challenge_stallion_slots drop constraint if exists %I', rec.conname);
  end loop;
end $$;

-- Keep QH numbers. Move TB numbers out of the way, then assign 1..N in enrollment order.
update public.challenge_stallion_slots
  set slot_number = slot_number + 100000
  where breed = 'TB'
    and slot_number < 100000;

with ranked as (
  select
    id,
    row_number() over (order by created_at, slot_number, id) as n
  from public.challenge_stallion_slots
  where breed = 'TB'
)
update public.challenge_stallion_slots s
  set slot_number = ranked.n,
      wave_tier = case
        when ranked.n <= 10 then 'founding_1'
        when ranked.n <= 25 then 'founding_2'
        when ranked.n <= 50 then 'founding_3'
        when ranked.n <= 100 then 'growth'
        else 'open'
      end,
      is_founding_slot = ranked.n <= 50,
      locked_renewal_fee = case
        when ranked.n <= 50 then coalesce(s.locked_renewal_fee, case
          when ranked.n <= 10 then 500.00
          when ranked.n <= 25 then 1500.00
          else 2500.00
        end)
        else s.locked_renewal_fee
      end
  from ranked
  where s.id = ranked.id;

create unique index if not exists challenge_stallion_slots_breed_slot
  on public.challenge_stallion_slots (breed, slot_number);

do $$
declare
  rec record;
begin
  for rec in
    select c.conname
    from pg_constraint c
    where c.conrelid = 'public.challenge_quarterly_payouts'::regclass
      and c.contype = 'u'
      and pg_get_constraintdef(c.oid) = 'UNIQUE (quarter_id, division, rank)'
  loop
    execute format('alter table public.challenge_quarterly_payouts drop constraint if exists %I', rec.conname);
  end loop;
end $$;

create unique index if not exists challenge_quarterly_payouts_breed_rank
  on public.challenge_quarterly_payouts (quarter_id, breed, division, rank);
create unique index if not exists challenge_quarterly_payouts_breed_horse
  on public.challenge_quarterly_payouts (quarter_id, breed, division, horse_id);

alter table public.challenge_quarter_locks
  drop constraint if exists challenge_quarter_locks_pkey;
alter table public.challenge_quarter_locks
  add primary key (quarter_id, breed);

create index if not exists challenge_fee_ledger_breed
  on public.challenge_fee_ledger (breed, quarter_id);
create index if not exists challenge_quarterly_payouts_breed
  on public.challenge_quarterly_payouts (breed, quarter_id);
create index if not exists challenge_rank_snapshots_breed
  on public.challenge_rank_snapshots (breed, quarter_id, division);
create index if not exists challenge_disbursements_breed
  on public.challenge_disbursements (breed, quarter_id);

notify pgrst, 'reload schema';
commit;
