-- NOT applied to production. Apply after 202612030002_notifications_everywhere.sql
-- and 202612270001_dashboard_growth_automation.sql. Deploy does not apply this file.
-- Safe to re-run; adds, never removes existing rows.
--
-- 10-minute pre-race alerts:
--   pre_race_followed  — personal alert for a horse the member follows or tracks.
--   pre_race_community — community discovery when a followed horse races in about 10 minutes.
-- pre_race_broadcast_receipts keeps the 3-per-user-per-day cap and one broadcast per race
-- across restarts.

begin;

insert into public.notification_categories (key, label, description, sort, default_level, min_level, own_switches, audience) values
  ('pre_race_followed', 'Horse races in 10 min',
   'A personal alert about 10 minutes before a horse you follow or track is due to race.',
   71, 'all', 'off', false, 'everyone'),
  ('pre_race_community', 'Followed horses racing soon',
   'A community note when a horse another member follows races in about 10 minutes. At most 3 of these a day.',
   126, 'all', 'off', false, 'everyone')
on conflict (key) do update set label = excluded.label, description = excluded.description, sort = excluded.sort,
  default_level = excluded.default_level, min_level = excluded.min_level, own_switches = excluded.own_switches,
  audience = excluded.audience;

insert into public.notification_kinds (kind, category, legacy) values
  ('pre_race_followed', 'pre_race_followed', false),
  ('pre_race_community', 'pre_race_community', false)
on conflict (kind) do update set category = excluded.category, legacy = excluded.legacy;

create table if not exists public.pre_race_broadcast_receipts (
  user_id uuid not null references public.accounts(id) on delete cascade,
  race_ref text not null check (char_length(race_ref) between 1 and 160),
  day date not null,
  sent_at timestamptz not null default now(),
  primary key (user_id, race_ref)
);
create index if not exists pre_race_broadcast_receipts_day
  on public.pre_race_broadcast_receipts (user_id, day);
create index if not exists pre_race_broadcast_receipts_race
  on public.pre_race_broadcast_receipts (race_ref);

alter table public.pre_race_broadcast_receipts enable row level security;
revoke all on public.pre_race_broadcast_receipts from public, anon, authenticated;
grant select, insert, update, delete on public.pre_race_broadcast_receipts to service_role;

-- Claims the next chunk of community-broadcast recipients. Skips followers of the horses in
-- this race, anyone who already got this race, and anyone who already has 3 broadcasts today.
create or replace function public.pre_race_broadcast_claim(
  p_race_ref text,
  p_day date,
  p_exclude uuid[],
  p_limit integer
) returns uuid[]
language plpgsql security definer set search_path = '' as $$
declare ids uuid[];
begin
  if p_race_ref is null or char_length(p_race_ref) < 1 or char_length(p_race_ref) > 160 or p_day is null then
    return '{}';
  end if;
  with picked as (
    select a.id
    from public.accounts a
    left join public.notification_settings s on s.user_id = a.id
    where a.status = 'active'
      and (p_exclude is null or a.id <> all (p_exclude))
      and public.notification_level(coalesce(s.categories, '{}'::jsonb), 'pre_race_community') <> 'off'
      and not exists (
        select 1 from public.pre_race_broadcast_receipts r
        where r.user_id = a.id and r.race_ref = p_race_ref)
      and (
        select count(*) from public.pre_race_broadcast_receipts r
        where r.user_id = a.id and r.day = p_day
      ) < 3
      and not exists (
        select 1 from public.chat_alerts x
        where x.user_id = a.id and x.kind = 'pre_race_community' and x.ref = ('prerace-community:' || p_race_ref))
    order by a.created_at, a.id
    limit least(greatest(coalesce(p_limit, 40), 1), 80)
  ),
  saved as (
    insert into public.pre_race_broadcast_receipts (user_id, race_ref, day)
    select id, p_race_ref, p_day from picked
    on conflict do nothing
    returning user_id
  )
  select coalesce(array_agg(user_id), '{}') into ids from saved;
  return ids;
end $$;

revoke all on function public.pre_race_broadcast_claim(text, date, uuid[], integer) from public, anon, authenticated;
grant execute on function public.pre_race_broadcast_claim(text, date, uuid[], integer) to service_role;

notify pgrst, 'reload schema';
commit;
