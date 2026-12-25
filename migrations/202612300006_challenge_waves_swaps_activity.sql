-- Supreme Q Racing Challenge: uncapped escalating waves, mares-bred book size,
-- transferable founding program slots, stallion swap, and activity ticker.
-- Additive. Deploy does not apply this file. Safe to re-run.
-- Rollback: migrations/202612300006_challenge_waves_swaps_activity.down.sql
-- RLS stays on. Browser roles stay revoked. service_role only.
-- Slots are transferable stallion program slots, not shares or investments.
-- Default wave ladder: slots 1-10 $500, 11-25 $1,500, 26-50 $2,500, 51-100 $4,000, 101+ $5,000.
-- Default pool split: 80% Bonus Pool / 20% Admin Reserve.
-- Re-running 202612300001 does not rewrite an existing challenge_config row
-- (`insert ... on conflict do nothing`). The original Stage 1 row used 70/30.
-- This file changes the column defaults and upgrades that original 70/30 row
-- to 80/20. A later admin split that is not 70/30 is left unchanged.

begin;

alter table public.challenge_config
  add column if not exists founding_wave_fee numeric(10,2) not null default 500.00
    check (founding_wave_fee >= 0),
  add column if not exists founding_1_fee numeric(10,2) not null default 500.00
    check (founding_1_fee >= 0),
  add column if not exists founding_2_fee numeric(10,2) not null default 1500.00
    check (founding_2_fee >= 0),
  add column if not exists founding_3_fee numeric(10,2) not null default 2500.00
    check (founding_3_fee >= 0),
  add column if not exists growth_wave_fee numeric(10,2) not null default 4000.00
    check (growth_wave_fee >= 0),
  add column if not exists open_wave_fee numeric(10,2) not null default 5000.00
    check (open_wave_fee >= 0),
  add column if not exists small_book_multiplier numeric(6,3) not null default 0.600
    check (small_book_multiplier > 0),
  add column if not exists mid_book_multiplier numeric(6,3) not null default 1.000
    check (mid_book_multiplier > 0),
  add column if not exists commercial_book_multiplier numeric(6,3) not null default 1.400
    check (commercial_book_multiplier > 0),
  add column if not exists founding_1_end integer not null default 10
    check (founding_1_end between 1 and 500),
  add column if not exists founding_2_end integer not null default 25
    check (founding_2_end between 2 and 500),
  add column if not exists founding_wave_slots integer not null default 50
    check (founding_wave_slots between 1 and 500),
  add column if not exists growth_wave_end integer not null default 100
    check (growth_wave_end between 2 and 5000);

alter table public.challenge_config
  alter column purse_pool_split set default 80.00;
alter table public.challenge_config
  alter column admin_reserve_split set default 20.00;

update public.challenge_config
  set purse_pool_split = 80.00,
      admin_reserve_split = 20.00,
      updated_at = now()
  where id = 1
    and purse_pool_split = 70.00
    and admin_reserve_split = 30.00;

alter table public.challenge_stallion_slots
  add column if not exists wave_tier text not null default 'founding_1',
  add column if not exists is_founding_slot boolean not null default false,
  add column if not exists locked_renewal_fee numeric(10,2),
  add column if not exists mares_bred_per_year integer,
  add column if not exists swaps_used_this_season integer not null default 0,
  add column if not exists swap_season_year integer,
  add column if not exists transferable boolean not null default true;

alter table public.challenge_stallion_slots
  drop constraint if exists challenge_stallion_slots_wave_tier_check;
alter table public.challenge_stallion_slots
  add constraint challenge_stallion_slots_wave_tier_check
  check (wave_tier in ('founding', 'founding_1', 'founding_2', 'founding_3', 'growth', 'open'));

alter table public.challenge_stallion_slots
  drop constraint if exists challenge_stallion_slots_mares_bred_check;
alter table public.challenge_stallion_slots
  add constraint challenge_stallion_slots_mares_bred_check
  check (mares_bred_per_year is null or mares_bred_per_year >= 1);

alter table public.challenge_stallion_slots
  drop constraint if exists challenge_stallion_slots_swaps_used_check;
alter table public.challenge_stallion_slots
  add constraint challenge_stallion_slots_swaps_used_check
  check (swaps_used_this_season >= 0);

alter table public.challenge_stallion_slots
  drop constraint if exists challenge_stallion_slots_locked_renewal_fee_check;
alter table public.challenge_stallion_slots
  add constraint challenge_stallion_slots_locked_renewal_fee_check
  check (locked_renewal_fee is null or locked_renewal_fee >= 0);

update public.challenge_stallion_slots
  set wave_tier = case
        when slot_number <= 10 then 'founding_1'
        when slot_number <= 25 then 'founding_2'
        when slot_number <= 50 then 'founding_3'
        when slot_number <= 100 then 'growth'
        else 'open'
      end,
      is_founding_slot = slot_number <= 50,
      locked_renewal_fee = case
        when slot_number <= 10 then coalesce(locked_renewal_fee, 500.00)
        when slot_number <= 25 then coalesce(locked_renewal_fee, 1500.00)
        when slot_number <= 50 then coalesce(locked_renewal_fee, 2500.00)
        else locked_renewal_fee
      end,
      mares_bred_per_year = coalesce(mares_bred_per_year, 25),
      transferable = coalesce(transferable, true)
  where true;

create table if not exists public.challenge_activity_events (
  id uuid primary key default gen_random_uuid(),
  event_type text not null check (event_type in (
    'stallion_enrolled',
    'horse_nominated',
    'stallion_swapped',
    'slot_transferred',
    'milestone'
  )),
  breed text not null default 'QH' check (breed in ('QH', 'TB')),
  headline text not null check (char_length(btrim(headline)) between 1 and 280),
  pool_delta_cents integer not null default 0,
  slot_number integer check (slot_number is null or slot_number >= 1),
  stallion_name text check (stallion_name is null or char_length(btrim(stallion_name)) between 1 and 255),
  horse_name text check (horse_name is null or char_length(btrim(horse_name)) between 1 and 255),
  actor_display text check (actor_display is null or char_length(btrim(actor_display)) between 1 and 120),
  created_at timestamptz not null default now()
);

create index if not exists challenge_activity_events_created
  on public.challenge_activity_events (created_at desc);
create index if not exists challenge_activity_events_breed
  on public.challenge_activity_events (breed, created_at desc);

alter table public.challenge_activity_events enable row level security;

revoke all on public.challenge_activity_events from public, anon, authenticated;
grant select, insert, update, delete on public.challenge_activity_events to service_role;

notify pgrst, 'reload schema';
commit;
