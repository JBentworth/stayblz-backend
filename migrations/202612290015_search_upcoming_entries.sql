-- Name indexes for horse search across stored entries, history, and results.
-- Additive. Deploy does not apply this file. Safe to re-run.
-- Search still answers without these indexes; they only keep name lookups fast.

begin;

create index if not exists formfav_entries_horse_name_lower
  on public.formfav_entries (lower(horse_name));

create index if not exists formfav_horses_horse_name_lower
  on public.formfav_horses (lower(horse_name));

create index if not exists horse_career_starts_horse_name_lower
  on public.horse_career_starts (lower(horse_name));

create index if not exists racing_horses_name_lower
  on public.racing_horses (lower(name));

notify pgrst, 'reload schema';
commit;
