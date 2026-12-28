-- Supreme Q Racing Challenge: Quarter Horse and Thoroughbred breed columns.
-- Additive. Deploy does not apply this file. Safe to re-run.
-- Rollback: migrations/202612300005_challenge_breeds.down.sql
-- RLS, grants, and existing Challenge tables stay unchanged.

begin;

alter table public.challenge_stallion_slots
  add column if not exists breed text not null default 'QH';

alter table public.challenge_stallion_slots
  drop constraint if exists challenge_stallion_slots_breed_check;
alter table public.challenge_stallion_slots
  add constraint challenge_stallion_slots_breed_check
  check (breed in ('QH', 'TB'));

alter table public.challenge_nominations
  add column if not exists breed text not null default 'QH';

alter table public.challenge_nominations
  drop constraint if exists challenge_nominations_breed_check;
alter table public.challenge_nominations
  add constraint challenge_nominations_breed_check
  check (breed in ('QH', 'TB'));

create index if not exists challenge_stallion_slots_breed
  on public.challenge_stallion_slots (breed, status);
create index if not exists challenge_nominations_breed
  on public.challenge_nominations (breed, status);

notify pgrst, 'reload schema';
commit;
