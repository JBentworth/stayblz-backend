-- Drops the Quarter Horse / Thoroughbred breed columns added by 202612300005.
-- Apply only after this API is no longer deployed, and only with approval.

begin;

drop index if exists public.challenge_nominations_breed;
drop index if exists public.challenge_stallion_slots_breed;

alter table public.challenge_nominations
  drop constraint if exists challenge_nominations_breed_check;
alter table public.challenge_nominations
  drop column if exists breed;

alter table public.challenge_stallion_slots
  drop constraint if exists challenge_stallion_slots_breed_check;
alter table public.challenge_stallion_slots
  drop column if exists breed;

notify pgrst, 'reload schema';
commit;
