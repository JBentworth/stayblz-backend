-- Stayblz Paddock: repeating meetings and automatic reminders (2026-12-04, boss: "an easy way to schedule
-- future meetings, a mini calendar in the Paddock").
-- Apply after 202612030002_notifications_everywhere.sql.
--
-- A repeating meeting stays ONE Paddock (one code, one link): scheduled_for is its first start, repeat_rule
-- says how often, repeat_until is the last day (null = no end). The API works out each date in the host's
-- time zone (time_zone, from their browser) with lib/paddockRepeat.ts.
-- Reminders: every minute the API asks paddock_reminders_due() for meetings whose next start is close, and
-- claims each start once with paddock_reminder_claim() (reminded_for only moves forward = never twice), then
-- tells the people the meeting names through notify() (kind 'call', so the "Calls and meetings" setting applies).
begin;

alter table public.paddock_meetings
  add column if not exists repeat_rule text
    check (repeat_rule is null or repeat_rule in ('daily', 'weekdays', 'weekly', 'biweekly', 'monthly')),
  add column if not exists repeat_until timestamptz,
  add column if not exists time_zone text check (time_zone is null or length(time_zone) between 1 and 64),
  add column if not exists remind_minutes integer not null default 10
    check (remind_minutes in (0, 5, 10, 15, 30, 60, 1440)),
  add column if not exists reminded_for timestamptz;

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'paddock_meetings_repeat_needs_start') then
    alter table public.paddock_meetings add constraint paddock_meetings_repeat_needs_start
      check (repeat_rule is null or scheduled_for is not null);
  end if;
end $$;

create index if not exists paddock_meetings_scheduled on public.paddock_meetings (scheduled_for)
  where scheduled_for is not null;

-- Same shape as before, plus the repeat and reminder fields.
create or replace function public.paddock_out(m public.paddock_meetings, p_user uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'id', m.id,
    'code', m.code,
    'title', m.title,
    'hostId', m.host_id,
    'hostName', public.paddock_name(m.host_id),
    'scheduledFor', m.scheduled_for,
    'durationMinutes', m.duration_minutes,
    'access', m.access,
    'guestsAllowed', m.guests_allowed,
    'stableId', m.stable_id,
    'stableName', (select s.name from public.member_stables s where s.id = m.stable_id),
    'cohostIds', to_jsonb(m.cohost_ids),
    'createdAt', m.created_at,
    'lastLiveAt', m.last_live_at,
    'repeat', m.repeat_rule,
    'repeatUntil', m.repeat_until,
    'timeZone', m.time_zone,
    'remindMinutes', m.remind_minutes,
    'role', public.paddock_role(m, p_user),
    'removed', coalesce((select t.removed from public.paddock_attendance t
                          where t.meeting_id = m.id and t.account_id = p_user), false),
    'lastJoinedAt', (select t.last_joined_at from public.paddock_attendance t
                      where t.meeting_id = m.id and t.account_id = p_user),
    -- Only the host sees who is invited (to edit the list).
    'invitees', case when m.host_id = p_user then coalesce((
      select jsonb_agg(jsonb_build_object('id', a.id, 'name', public.paddock_name(a.id)) order by a.first_name, a.last_name)
      from public.accounts a where a.id = any (m.invitee_ids)), '[]'::jsonb) else null end
  )
$$;

-- The Paddock home: as before, but repeating series that haven't ended and meetings still ahead always make
-- the list (an old repeating meeting would otherwise fall off behind newer one-off calls).
create or replace function public.paddock_home(p_user uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(item order by keep desc, sort_at desc), '[]'::jsonb)
  from (
    select public.paddock_out(m, p_user) as item,
           coalesce(m.scheduled_for > now() - interval '1 day'
             or (m.repeat_rule is not null and (m.repeat_until is null or m.repeat_until > now())), false) as keep,
           greatest(coalesce(m.scheduled_for, m.created_at), coalesce(t.last_joined_at, m.created_at)) as sort_at
    from public.paddock_meetings m
    left join public.paddock_attendance t on t.meeting_id = m.id and t.account_id = p_user
    where (t.removed is null or t.removed = false)
      and (
        m.host_id = p_user
        or p_user = any (m.cohost_ids)
        or p_user = any (m.invitee_ids)
        or t.account_id is not null
        or (m.stable_id is not null and exists (
          select 1 from public.stable_memberships s where s.stable_id = m.stable_id and s.user_id = p_user))
      )
    order by keep desc, sort_at desc
    limit 80
  ) recent
$$;

-- Meetings that may need a reminder soon: one-off meetings starting within their reminder time (plus a
-- minute), and every repeating series still running. The API works out the exact next start.
create or replace function public.paddock_reminders_due(p_now timestamptz) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', m.id,
    'code', m.code,
    'title', m.title,
    'scheduledFor', m.scheduled_for,
    'durationMinutes', m.duration_minutes,
    'repeat', m.repeat_rule,
    'repeatUntil', m.repeat_until,
    'timeZone', m.time_zone,
    'remindMinutes', m.remind_minutes,
    'remindedFor', m.reminded_for
  )), '[]'::jsonb)
  from (
    select * from public.paddock_meetings m
    where m.remind_minutes > 0
      and m.scheduled_for is not null
      and (
        (m.repeat_rule is null and m.scheduled_for > p_now - interval '1 minute'
          and m.scheduled_for <= p_now + make_interval(mins => m.remind_minutes + 1))
        or (m.repeat_rule is not null and (m.repeat_until is null or m.repeat_until > p_now - interval '1 day'))
      )
    order by m.scheduled_for
    limit 1000
  ) m
$$;

-- Claim one start for its reminder. Returns who to tell (host, co-hosts, invited people and the linked stable;
-- never people the host removed), or null when that start (or a later one) was already claimed.
create or replace function public.paddock_reminder_claim(p_meeting uuid, p_start timestamptz) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  m public.paddock_meetings;
begin
  update public.paddock_meetings
     set reminded_for = p_start
   where id = p_meeting and (reminded_for is null or reminded_for < p_start)
  returning * into m;
  if not found then
    return null;
  end if;
  return jsonb_build_object('people', coalesce((
    select jsonb_agg(distinct who.id)
    from (
      select m.host_id as id
      union select unnest(m.cohost_ids)
      union select unnest(m.invitee_ids)
      union select s.user_id from public.stable_memberships s where m.stable_id is not null and s.stable_id = m.stable_id
    ) who
    where not exists (select 1 from public.paddock_attendance t
                      where t.meeting_id = m.id and t.account_id = who.id and t.removed)
  ), '[]'::jsonb));
end $$;

-- Every paddock_* function: service role only.
do $$ declare f record; begin
  for f in select p.oid::regprocedure as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'public' and p.proname like 'paddock\_%' loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    execute format('grant execute on function %s to service_role', f.sig);
  end loop;
end $$;

notify pgrst, 'reload schema';
commit;
