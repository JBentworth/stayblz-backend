-- Supreme Q Racing Challenge: stud-fee points handicap.
-- One bonus pool per breed stays in place. This file does not split pools,
-- slots, or divisions. QH and TB keep separate programs.
-- Additive. Deploy does not apply this file. Safe to re-run.
-- Rollback: migrations/202701070007_challenge_stud_fee_handicap.down.sql
-- RLS stays on. Browser roles stay revoked. service_role only.
-- Conception year is foal birth year minus 1. A locked advertised fee on a
-- nomination is not rewritten when a later breeding-year fee is recorded.

begin;

alter table public.challenge_nominations
  add column if not exists conception_year integer,
  add column if not exists locked_stud_fee numeric(12,2),
  add column if not exists stud_fee_multiplier numeric(6,3) not null default 1.000,
  add column if not exists stud_fee_needed boolean not null default true,
  add column if not exists stud_fee_locked_at timestamptz;

alter table public.challenge_nominations
  drop constraint if exists challenge_nominations_conception_year_check;
alter table public.challenge_nominations
  add constraint challenge_nominations_conception_year_check
  check (conception_year is null or conception_year between 1989 and 2099);

alter table public.challenge_nominations
  drop constraint if exists challenge_nominations_locked_stud_fee_check;
alter table public.challenge_nominations
  add constraint challenge_nominations_locked_stud_fee_check
  check (locked_stud_fee is null or locked_stud_fee >= 0);

alter table public.challenge_nominations
  drop constraint if exists challenge_nominations_stud_fee_multiplier_check;
alter table public.challenge_nominations
  add constraint challenge_nominations_stud_fee_multiplier_check
  check (stud_fee_multiplier > 0);

update public.challenge_nominations
  set conception_year = foal_year - 1
  where conception_year is null
    and foal_year between 1990 and 2100;

create index if not exists challenge_nominations_stud_fee_needed
  on public.challenge_nominations (stud_fee_needed, sire_slot_id, conception_year);

alter table public.challenge_race_results
  add column if not exists stud_fee_multiplier numeric(6,3) not null default 1.000,
  add column if not exists conception_year integer,
  add column if not exists advertised_stud_fee numeric(12,2),
  add column if not exists stud_fee_needed boolean not null default true;

alter table public.challenge_race_results
  drop constraint if exists challenge_race_results_stud_fee_multiplier_check;
alter table public.challenge_race_results
  add constraint challenge_race_results_stud_fee_multiplier_check
  check (stud_fee_multiplier > 0);

create table if not exists public.challenge_stallion_stud_fees (
  id uuid primary key default gen_random_uuid(),
  stallion_slot_id uuid not null references public.challenge_stallion_slots(id) on delete cascade,
  equibase_sire_id text check (equibase_sire_id is null or char_length(btrim(equibase_sire_id)) between 1 and 64),
  stallion_name text not null check (char_length(btrim(stallion_name)) between 1 and 255),
  breed text not null default 'QH' check (breed in ('QH', 'TB')),
  breeding_year integer not null check (breeding_year between 1989 and 2099),
  advertised_fee numeric(12,2) not null check (advertised_fee >= 0),
  source text check (source is null or char_length(btrim(source)) between 1 and 240),
  verified_by uuid references public.accounts(id) on delete set null,
  verified_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (stallion_slot_id, breeding_year)
);

create index if not exists challenge_stallion_stud_fees_sire_year
  on public.challenge_stallion_stud_fees (equibase_sire_id, breeding_year);
create index if not exists challenge_stallion_stud_fees_year
  on public.challenge_stallion_stud_fees (breeding_year, breed);
create index if not exists challenge_stallion_stud_fees_verified_by
  on public.challenge_stallion_stud_fees (verified_by);

alter table public.challenge_stallion_stud_fees enable row level security;

revoke all on public.challenge_stallion_stud_fees from public, anon, authenticated;
grant select, insert, update, delete on public.challenge_stallion_stud_fees to service_role;

update public.challenge_config
  set rules = coalesce(rules, '{}'::jsonb) || jsonb_build_object(
    'studFeeTiers',
    jsonb_build_object(
      'QH', jsonb_build_object(
        'lowMaxExclusive', 2500,
        'midMaxInclusive', 7500,
        'lowMultiplier', 1.5,
        'midMultiplier', 1.25,
        'highMultiplier', 1.0
      ),
      'TB', jsonb_build_object(
        'lowMaxExclusive', 2500,
        'midMaxInclusive', 7500,
        'lowMultiplier', 1.5,
        'midMultiplier', 1.25,
        'highMultiplier', 1.0
      )
    )
  ),
  updated_at = now()
  where id = 1
    and (rules -> 'studFeeTiers') is null;

notify pgrst, 'reload schema';
commit;
