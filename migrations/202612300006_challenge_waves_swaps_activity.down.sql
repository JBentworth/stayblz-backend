-- Drops wave, swap, transfer, and activity objects added by 202612300006.
-- Apply only after this API is no longer deployed, and only with approval.

begin;

drop index if exists public.challenge_activity_events_breed;
drop index if exists public.challenge_activity_events_created;
drop table if exists public.challenge_activity_events;

alter table public.challenge_stallion_slots
  drop constraint if exists challenge_stallion_slots_locked_renewal_fee_check;
alter table public.challenge_stallion_slots
  drop constraint if exists challenge_stallion_slots_swaps_used_check;
alter table public.challenge_stallion_slots
  drop constraint if exists challenge_stallion_slots_mares_bred_check;
alter table public.challenge_stallion_slots
  drop constraint if exists challenge_stallion_slots_wave_tier_check;

alter table public.challenge_stallion_slots
  drop column if exists transferable,
  drop column if exists swap_season_year,
  drop column if exists swaps_used_this_season,
  drop column if exists mares_bred_per_year,
  drop column if exists locked_renewal_fee,
  drop column if exists is_founding_slot,
  drop column if exists wave_tier;

update public.challenge_config
  set purse_pool_split = 70.00,
      admin_reserve_split = 30.00,
      updated_at = now()
  where id = 1
    and purse_pool_split = 80.00
    and admin_reserve_split = 20.00;

alter table public.challenge_config
  alter column purse_pool_split set default 70.00;
alter table public.challenge_config
  alter column admin_reserve_split set default 30.00;

alter table public.challenge_config
  drop column if exists growth_wave_end,
  drop column if exists founding_wave_slots,
  drop column if exists founding_2_end,
  drop column if exists founding_1_end,
  drop column if exists commercial_book_multiplier,
  drop column if exists mid_book_multiplier,
  drop column if exists small_book_multiplier,
  drop column if exists open_wave_fee,
  drop column if exists growth_wave_fee,
  drop column if exists founding_3_fee,
  drop column if exists founding_2_fee,
  drop column if exists founding_1_fee,
  drop column if exists founding_wave_fee;

notify pgrst, 'reload schema';
commit;
