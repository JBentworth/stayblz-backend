-- Read speed for Updates, admin racing days, and the breeding-agent queue.
-- Additive. Not applied by deploy. The API keeps the previous two-call Updates
-- path and the previous racing_admin_days body until this file is applied.

begin;

do $$
begin
  if exists (
    select 1 from information_schema.tables
    where table_schema = 'public' and table_name = 'breeding_report_agents'
  ) then
    create index if not exists breeding_report_agents_status_created
      on public.breeding_report_agents (status, created_at);
  end if;
end $$;

-- One round trip for the Updates feed and its reaction counts.
create or replace function public.list_site_updates_with_reactions(
  p_members boolean,
  p_kind text,
  p_query text,
  p_before timestamptz,
  p_limit integer,
  p_account uuid
) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  feed jsonb;
  slugs text[];
begin
  feed := public.list_site_updates(p_members, p_kind, p_query, p_before, p_limit);
  select coalesce(array_agg(slug), '{}'::text[])
    into slugs
  from (
    select distinct item->>'slug' as slug
    from jsonb_array_elements(coalesce(feed->'updates', '[]'::jsonb) || coalesce(feed->'pinned', '[]'::jsonb)) item
    where coalesce(item->>'slug', '') <> ''
  ) s;
  return feed || jsonb_build_object(
    'reactions',
    case when coalesce(array_length(slugs, 1), 0) = 0 then '{}'::jsonb
      else public.site_update_reactions_for(slugs, p_members, p_account)
    end
  );
end $$;

-- Count races and runners once for the days in range, instead of three
-- correlated subqueries per race day.
create or replace function public.racing_admin_days(p_from date, p_to date) returns jsonb
language sql stable security definer set search_path = '' as $$
  with days as (
    select d.id, d.race_date, d.status, d.published_at, d.updated_at, d.track_id, t.name as track_name,
      public.racing_track_json(t) as track
    from public.racing_days d
    join public.racing_tracks t on t.id = d.track_id
    where d.race_date between p_from and least(p_to, p_from + 800)
  ),
  race_counts as (
    select r.day_id,
      count(*)::int as races,
      count(*) filter (where r.status = 'official')::int as official
    from public.racing_races r
    join days d on d.id = r.day_id
    group by r.day_id
  ),
  runner_counts as (
    select r.day_id, count(*)::int as runners
    from public.racing_runners rn
    join public.racing_races r on r.id = rn.race_id
    join days d on d.id = r.day_id
    group by r.day_id
  )
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', d.id, 'date', d.race_date, 'status', d.status,
      'publishedAt', d.published_at, 'updatedAt', d.updated_at, 'track', d.track,
      'races', coalesce(rc.races, 0),
      'official', coalesce(rc.official, 0),
      'runners', coalesce(nc.runners, 0)
    ) order by d.race_date desc, d.track_name), '[]'::jsonb)
  from days d
  left join race_counts rc on rc.day_id = d.id
  left join runner_counts nc on nc.day_id = d.id
$$;

revoke all on function public.list_site_updates_with_reactions(boolean, text, text, timestamptz, integer, uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.list_site_updates_with_reactions(boolean, text, text, timestamptz, integer, uuid)
  to service_role;
revoke all on function public.racing_admin_days(date, date) from public, anon, authenticated, service_role;
grant execute on function public.racing_admin_days(date, date) to service_role;

notify pgrst, 'reload schema';
commit;
