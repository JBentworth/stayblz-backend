-- Reverses 202612130003_stallion_roster_sources.sql. Does not delete stallion rows.
begin;
alter table public.stallions drop column if exists photo_embed_url;
alter table public.stallions drop column if exists photo_hidden;
alter table public.stallions drop column if exists photo_credit;
alter table public.stallions drop column if exists listing_state;
drop table if exists public.stallion_index_names;
drop table if exists public.stallion_index_targets;
drop table if exists public.stallion_roster_runs;
drop table if exists public.stallion_roster_sources;
notify pgrst, 'reload schema';
commit;
