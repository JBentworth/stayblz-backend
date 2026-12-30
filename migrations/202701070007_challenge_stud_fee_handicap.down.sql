-- Drops the stud-fee handicap table, lock columns, and config tiers added by
-- 202701070007. Apply only after this API is no longer deployed, and only with
-- approval. Does not change pool, slot, or breed separation.

begin;

drop index if exists public.challenge_stallion_stud_fees_verified_by;
drop index if exists public.challenge_stallion_stud_fees_year;
drop index if exists public.challenge_stallion_stud_fees_sire_year;
drop table if exists public.challenge_stallion_stud_fees;

alter table public.challenge_race_results
  drop constraint if exists challenge_race_results_stud_fee_multiplier_check;
alter table public.challenge_race_results
  drop column if exists stud_fee_needed,
  drop column if exists advertised_stud_fee,
  drop column if exists conception_year,
  drop column if exists stud_fee_multiplier;

drop index if exists public.challenge_nominations_stud_fee_needed;
alter table public.challenge_nominations
  drop constraint if exists challenge_nominations_stud_fee_multiplier_check;
alter table public.challenge_nominations
  drop constraint if exists challenge_nominations_locked_stud_fee_check;
alter table public.challenge_nominations
  drop constraint if exists challenge_nominations_conception_year_check;
alter table public.challenge_nominations
  drop column if exists stud_fee_locked_at,
  drop column if exists stud_fee_needed,
  drop column if exists stud_fee_multiplier,
  drop column if exists locked_stud_fee,
  drop column if exists conception_year;

update public.challenge_config
  set rules = rules - 'studFeeTiers',
      updated_at = now()
  where id = 1
    and rules ? 'studFeeTiers';

notify pgrst, 'reload schema';
commit;
