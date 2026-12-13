-- Undo 202612150002. Drops Quarter Horse hip-index rows so the house check can shrink.
begin;

delete from public.auction_hip_index where house in ('heritage', 'ruidoso', 'tqha');

alter table public.auction_hip_index drop constraint if exists auction_hip_index_house_check;

alter table public.auction_hip_index
  add constraint auction_hip_index_house_check
  check (house in ('fasig', 'keeneland', 'obs'));

drop index if exists public.auction_hip_index_subject;

alter table public.auction_hip_index drop column if exists subject_key;
alter table public.auction_hip_index drop column if exists subject;

commit;
