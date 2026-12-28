-- Restore the racing-horse foreign key. This fails if any saved match uses a community horse id.
-- Remove or rewrite those rows before running this file. Deploy does not run it.
begin;

drop index if exists public.auction_hip_suggestions_horse_status;

alter table public.auction_hip_suggestions
  drop constraint if exists auction_hip_suggestions_horse_id_fkey;

alter table public.auction_hip_suggestions
  add constraint auction_hip_suggestions_horse_id_fkey
  foreign key (horse_id) references public.racing_horses(id) on delete cascade;

notify pgrst, 'reload schema';
commit;
