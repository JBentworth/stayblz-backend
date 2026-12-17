-- Removes the permanent FormFav snapshot and catalog tables added by 202612270002_formfav_archive.sql.
-- Restores formfav_history_prune to the year-window delete from 202611280001_formfav_history.sql.
-- Does not drop formfav_archive or the 2026-11-28 history tables.

begin;

drop function if exists public.formfav_snapshot_touch(text, text, date, text, jsonb);
drop function if exists public.formfav_catalog_upsert(jsonb);

drop table if exists public.formfav_workouts;
drop table if exists public.formfav_track_bias;
drop table if exists public.formfav_predictions;
drop table if exists public.formfav_person_profiles;
drop table if exists public.formfav_horse_profiles;
drop table if exists public.formfav_entries;
drop table if exists public.formfav_cards;
drop table if exists public.formfav_meetings;
drop table if exists public.formfav_snapshots;

create or replace function public.formfav_history_prune(p_keep_days int) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  cutoff date := current_date - greatest(coalesce(p_keep_days, 365), 30);
  n_races int;
  n_horses int;
  n_people int;
begin
  delete from public.formfav_races where race_date < cutoff;
  get diagnostics n_races = row_count;
  delete from public.formfav_history_days where race_date < cutoff;
  delete from public.formfav_horses h where h.last_date < cutoff
    and not exists (select 1 from public.formfav_starts s where s.horse_id = h.id);
  get diagnostics n_horses = row_count;
  delete from public.formfav_people p where p.last_date < cutoff
    and not exists (select 1 from public.formfav_starts s where s.jockey_id = p.id or s.trainer_id = p.id);
  get diagnostics n_people = row_count;
  return jsonb_build_object('races', n_races, 'horses', n_horses, 'people', n_people, 'cutoff', cutoff);
end $$;

revoke all on function public.formfav_history_prune(int) from public, anon, authenticated;
grant execute on function public.formfav_history_prune(int) to service_role;

notify pgrst, 'reload schema';

commit;
