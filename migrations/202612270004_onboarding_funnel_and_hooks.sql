-- Onboarding funnel events and opt-in return nudges for /dashboard Getting Started.
-- Apply after 202612270001_dashboard_growth_automation.sql. Safe to re-run; adds, never removes existing rows.
-- Not applied by opening the pull request. The API answers without these tables (empty defaults, one log line).
--
-- onboarding_events is append-only telemetry: step views, clicks, completions, and dismissals.
-- growth_automation_state is one row per Stayblz member. It records onboarding_share_completed_at and whether
-- a Day 1 / Day 3 setup nudge is still allowed.
--
-- Nudges are bell and Web Push only, and only for an active member who turned alerts on during setup,
-- has not finished Getting Started, and has not dismissed it. The category defaults to off.
-- These are first-party Stayblz member messages. They never read billing_clients and never message a barn's clients.

begin;

insert into public.notification_categories (key, label, description, sort, default_level, min_level, own_switches, audience) values
  ('onboarding_return', 'Getting Started reminders',
   'A Day 1 and Day 3 reminder to finish Getting Started, only after you turn alerts on. In the app and on your phone. Never a text.',
   129, 'off', 'off', false, 'everyone')
on conflict (key) do update set label = excluded.label, description = excluded.description, sort = excluded.sort,
  default_level = excluded.default_level, min_level = excluded.min_level, own_switches = excluded.own_switches,
  audience = excluded.audience;

insert into public.notification_kinds (kind, category, legacy) values
  ('onboarding_nudge', 'onboarding_return', false)
on conflict (kind) do update set category = excluded.category, legacy = excluded.legacy;

create table if not exists public.onboarding_events (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.accounts(id) on delete cascade,
  event_type text not null check (char_length(event_type) between 1 and 64 and event_type ~ '^[a-z][a-z0-9_]*$'),
  step_key text check (step_key is null or (char_length(step_key) between 1 and 40 and step_key ~ '^[a-z][a-z0-9_]*$')),
  channel text check (channel is null or (char_length(channel) between 1 and 32 and channel ~ '^[a-z][a-z0-9_]*$')),
  surface text check (surface is null or (char_length(surface) between 1 and 40 and surface ~ '^[a-z][a-z0-9_]*$')),
  completed_count integer check (completed_count is null or completed_count between 0 and 20),
  metadata jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object' and octet_length(metadata::text) <= 2000),
  created_at timestamptz not null default now()
);
create index if not exists onboarding_events_user_created
  on public.onboarding_events (user_id, created_at desc);
create index if not exists onboarding_events_type_step_created
  on public.onboarding_events (event_type, step_key, created_at desc);

create table if not exists public.growth_automation_state (
  user_id uuid primary key references public.accounts(id) on delete cascade,
  onboarding_share_completed_at timestamptz,
  alerts_opted_in_at timestamptz,
  first_horse_followed_at timestamptz,
  -- Set when this member follows a horse or turns alerts on. Race-day entries and results still go out
  -- through the existing racing and linked-horse schedulers. This column does not send those alerts.
  followed_horse_alerts_armed_at timestamptz,
  onboarding_completed_at timestamptz,
  dismissed_at timestamptz,
  day1_nudge_sent_at timestamptz,
  day3_nudge_sent_at timestamptz,
  updated_at timestamptz not null default now()
);

-- Sets only the flags passed as true. A timestamp already stored is left where it is.
create or replace function public.onboarding_state_touch(
  p_user uuid,
  p_share boolean,
  p_alerts boolean,
  p_horse boolean,
  p_dismiss boolean,
  p_complete boolean
) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if p_user is null or not exists (select 1 from public.accounts a where a.id = p_user) then
    return;
  end if;
  insert into public.growth_automation_state (user_id) values (p_user)
  on conflict (user_id) do nothing;
  update public.growth_automation_state set
    onboarding_share_completed_at = case when p_share then coalesce(onboarding_share_completed_at, now()) else onboarding_share_completed_at end,
    alerts_opted_in_at = case when p_alerts then coalesce(alerts_opted_in_at, now()) else alerts_opted_in_at end,
    first_horse_followed_at = case when p_horse then coalesce(first_horse_followed_at, now()) else first_horse_followed_at end,
    followed_horse_alerts_armed_at = case when p_alerts or p_horse then coalesce(followed_horse_alerts_armed_at, now()) else followed_horse_alerts_armed_at end,
    dismissed_at = case when p_dismiss then coalesce(dismissed_at, now()) else dismissed_at end,
    onboarding_completed_at = case when p_complete then coalesce(onboarding_completed_at, now()) else onboarding_completed_at end,
    updated_at = now()
  where user_id = p_user;
end $$;

-- Active members who opted in, have not finished or dismissed Getting Started, and still allow this category.
-- Accounts only. billing_clients is not read. A barn's clients are not in this list.
create or replace function public.onboarding_nudge_candidates(p_slot text, p_limit integer) returns uuid[]
language sql stable security definer set search_path = '' as $$
  select coalesce(array_agg(user_id), '{}') from (
    select g.user_id
    from public.growth_automation_state g
    join public.accounts a on a.id = g.user_id and a.status = 'active'
    left join public.notification_settings s on s.user_id = a.id
    left join public.member_dashboard d on d.user_id = a.id
    where g.alerts_opted_in_at is not null
      and g.onboarding_completed_at is null
      and g.dismissed_at is null
      and d.checklist_dismissed_at is null
      and public.notification_level(coalesce(s.categories, '{}'::jsonb), 'onboarding_nudge') <> 'off'
      and (
        (p_slot = 'day1'
          and g.day1_nudge_sent_at is null
          and g.day3_nudge_sent_at is null
          and g.alerts_opted_in_at <= now() - interval '24 hours')
        or
        (p_slot = 'day3'
          and g.day3_nudge_sent_at is null
          and g.day1_nudge_sent_at is not null
          and g.day1_nudge_sent_at <= now() - interval '24 hours'
          and g.alerts_opted_in_at <= now() - interval '72 hours')
      )
    order by g.alerts_opted_in_at
    limit least(greatest(coalesce(p_limit, 40), 1), 80)
  ) q
$$;

-- Claims one nudge. A second caller sees the timestamp and does not send again.
create or replace function public.onboarding_nudge_claim(p_user uuid, p_slot text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare claimed uuid;
begin
  if p_slot not in ('day1', 'day3') or p_user is null then
    return false;
  end if;
  update public.growth_automation_state g
  set day1_nudge_sent_at = case when p_slot = 'day1' then now() else g.day1_nudge_sent_at end,
      day3_nudge_sent_at = case when p_slot = 'day3' then now() else g.day3_nudge_sent_at end,
      updated_at = now()
  from public.accounts a
  left join public.notification_settings s on s.user_id = p_user
  left join public.member_dashboard d on d.user_id = p_user
  where g.user_id = p_user
    and a.id = g.user_id
    and a.status = 'active'
    and g.alerts_opted_in_at is not null
    and g.onboarding_completed_at is null
    and g.dismissed_at is null
    and d.checklist_dismissed_at is null
    and public.notification_level(coalesce(s.categories, '{}'::jsonb), 'onboarding_nudge') <> 'off'
    and (
      (p_slot = 'day1'
        and g.day1_nudge_sent_at is null
        and g.day3_nudge_sent_at is null
        and g.alerts_opted_in_at <= now() - interval '24 hours')
      or
      (p_slot = 'day3'
        and g.day3_nudge_sent_at is null
        and g.day1_nudge_sent_at is not null
        and g.day1_nudge_sent_at <= now() - interval '24 hours'
        and g.alerts_opted_in_at <= now() - interval '72 hours')
    )
  returning g.user_id into claimed;
  return claimed is not null;
end $$;

-- Real counts from onboarding_events. The four Getting Started steps are present even when they are zero.
create or replace function public.onboarding_funnel_summary() returns jsonb
language sql stable security definer set search_path = '' as $$
  with classified as (
    select
      step_key,
      channel,
      event_type,
      case
        when event_type in ('step_viewed', 'onboarding_step_viewed', 'view', 'onboarding_viewed', 'onboarding_strip_viewed') then 'view'
        when event_type in ('step_clicked', 'onboarding_step_clicked', 'click', 'onboarding_clicked') then 'click'
        when position('dismiss' in event_type) > 0 then 'dismissal'
        when position('complet' in event_type) > 0
          or event_type in ('onboarding_alerts_enabled', 'onboarding_horse_followed') then 'completion'
        else 'other'
      end as bucket
    from public.onboarding_events
  ),
  totals as (
    select
      count(*)::int as events,
      count(*) filter (where bucket = 'view')::int as views,
      count(*) filter (where bucket = 'click')::int as clicks,
      count(*) filter (where bucket = 'completion')::int as completions,
      count(*) filter (where bucket = 'dismissal')::int as dismissals
    from classified
  ),
  step_counts as (
    select step_key,
      count(*) filter (where bucket = 'view')::int as views,
      count(*) filter (where bucket = 'click')::int as clicks,
      count(*) filter (where bucket = 'completion')::int as completions,
      count(*) filter (where bucket = 'dismissal')::int as dismissals
    from classified
    where step_key is not null
    group by step_key
  ),
  known(step_key, ord) as (
    values ('profile'::text, 1), ('follow_horse'::text, 2), ('enable_alerts'::text, 3), ('share_or_invite'::text, 4)
  ),
  steps as (
    select coalesce(k.step_key, s.step_key) as step_key,
      coalesce(k.ord, 100) as ord,
      coalesce(s.views, 0) as views,
      coalesce(s.clicks, 0) as clicks,
      coalesce(s.completions, 0) as completions,
      coalesce(s.dismissals, 0) as dismissals
    from known k
    full join step_counts s on s.step_key = k.step_key
  ),
  channels as (
    select channel, count(*)::int as n
    from classified
    where channel is not null
      and bucket = 'completion'
      and (event_type = 'onboarding_share_completed' or step_key = 'share_or_invite')
    group by channel
  )
  select jsonb_build_object(
    'events', (select events from totals),
    'views', (select views from totals),
    'clicks', (select clicks from totals),
    'completions', (select completions from totals),
    'dismissals', (select dismissals from totals),
    'steps', coalesce((
      select jsonb_agg(jsonb_build_object(
        'stepKey', step_key,
        'views', views,
        'clicks', clicks,
        'completions', completions,
        'dismissals', dismissals
      ) order by ord, step_key)
      from steps
    ), '[]'::jsonb),
    'topShareChannels', coalesce((
      select jsonb_agg(jsonb_build_object('channel', channel, 'count', n) order by n desc, channel)
      from channels
    ), '[]'::jsonb)
  )
$$;

do $$ declare t text; begin
  foreach t in array array['onboarding_events', 'growth_automation_state'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
  end loop;
end $$;

do $$ declare f text; begin
  foreach f in array array[
    'onboarding_state_touch(uuid, boolean, boolean, boolean, boolean, boolean)',
    'onboarding_nudge_candidates(text, integer)',
    'onboarding_nudge_claim(uuid, text)',
    'onboarding_funnel_summary()'
  ] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end $$;

notify pgrst, 'reload schema';
commit;
