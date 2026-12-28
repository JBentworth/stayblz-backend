-- Drops the Gemini career-history tables and extra start columns only.
-- Does not delete FormFav, Sporting Life, racing, or Stayblz TV rows.
-- Apply only after this API is no longer deployed, and only with approval.

begin;

drop table if exists public.horse_career_gemini_lookups;
drop table if exists public.horse_career_gemini_state;

alter table if exists public.horse_career_starts
  drop column if exists speed_figure,
  drop column if exists purse_amount,
  drop column if exists claiming_price;

notify pgrst, 'reload schema';
commit;
