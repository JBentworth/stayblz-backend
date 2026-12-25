-- Restores the previous racing_admin_days body and drops the Updates feed helper
-- and the breeding-agent queue index added by 202612310002_chunk4_read_speed.sql.

begin;

create or replace function public.racing_admin_days(p_from date, p_to date) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', d.id, 'date', d.race_date, 'status', d.status,
      'publishedAt', d.published_at, 'updatedAt', d.updated_at, 'track', public.racing_track_json(t),
      'races', (select count(*) from public.racing_races r where r.day_id = d.id),
      'official', (select count(*) from public.racing_races r where r.day_id = d.id and r.status = 'official'),
      'runners', (select count(*) from public.racing_runners rn join public.racing_races r on r.id = rn.race_id
        where r.day_id = d.id))
    order by d.race_date desc, t.name), '[]'::jsonb)
  from public.racing_days d join public.racing_tracks t on t.id = d.track_id
  where d.race_date between p_from and least(p_to, p_from + 800)
$$;

drop function if exists public.list_site_updates_with_reactions(boolean, text, text, timestamptz, integer, uuid);
drop index if exists public.breeding_report_agents_status_created;

revoke all on function public.racing_admin_days(date, date) from public, anon, authenticated, service_role;
grant execute on function public.racing_admin_days(date, date) to service_role;

notify pgrst, 'reload schema';
commit;
