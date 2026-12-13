-- Quarter Horse houses on the hip index, and the catalogued horse's name.
-- Apply only when Jason says this feature goes live. Not applied with this change.
begin;

alter table public.auction_hip_index drop constraint if exists auction_hip_index_house_check;

alter table public.auction_hip_index
  add constraint auction_hip_index_house_check
  check (house in ('fasig', 'keeneland', 'obs', 'heritage', 'ruidoso', 'tqha'));

alter table public.auction_hip_index
  add column if not exists subject text not null default '' check (length(subject) <= 80),
  add column if not exists subject_key text not null default '' check (length(subject_key) <= 80);

create index if not exists auction_hip_index_subject
  on public.auction_hip_index (subject_key)
  where subject_key <> '';

commit;
