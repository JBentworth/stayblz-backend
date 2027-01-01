-- Read speed for Challenge, Virtual Stayblz, and Team tasks.
-- Additive. Deploy does not apply this file. The API keeps the previous query
-- path until these helpers exist. Safe to re-run.

begin;

create index if not exists challenge_quarterly_payouts_quarter_horse
  on public.challenge_quarterly_payouts (quarter_id, horse_id);

create index if not exists challenge_nominations_breeder
  on public.challenge_nominations (breeder_user_id)
  where breeder_user_id is not null;

create index if not exists challenge_stallion_slots_owner
  on public.challenge_stallion_slots (owner_user_id)
  where owner_user_id is not null;

create index if not exists member_stables_owner
  on public.member_stables (owner_id);

create index if not exists team_tasks_updated
  on public.team_tasks (updated_at desc, id);

create index if not exists formfav_horses_horse_name
  on public.formfav_horses (horse_name);

create index if not exists racing_horses_name
  on public.racing_horses (name);

-- One JSON object of comment/file counts, instead of paging every comment and file row.
create or replace function public.team_task_board_counts()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'comments', coalesce((
      select jsonb_object_agg(task_id::text, n)
      from (select task_id, count(*)::int as n from public.team_task_comments group by task_id) c
    ), '{}'::jsonb),
    'files', coalesce((
      select jsonb_object_agg(task_id::text, n)
      from (select task_id, count(*)::int as n from public.team_task_files group by task_id) f
    ), '{}'::jsonb)
  );
$$;

-- Entry counts for the horses on one Virtual Stayblz list.
create or replace function public.virtual_horse_entry_counts_for(p_ids uuid[])
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'virtual_horse_id', virtual_horse_id,
    'workouts', workouts,
    'races', races,
    'sales', sales,
    'notes', notes,
    'last_entry', last_entry
  )), '[]'::jsonb)
  from public.virtual_horse_entry_counts
  where virtual_horse_id = any(p_ids);
$$;

revoke all on function public.team_task_board_counts() from public, anon, authenticated, service_role;
grant execute on function public.team_task_board_counts() to service_role;
revoke all on function public.virtual_horse_entry_counts_for(uuid[]) from public, anon, authenticated, service_role;
grant execute on function public.virtual_horse_entry_counts_for(uuid[]) to service_role;

notify pgrst, 'reload schema';
commit;
