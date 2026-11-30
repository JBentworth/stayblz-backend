-- LOCAL until a release is approved. Apply after 202611280001_formfav_history.sql. Safe to re-run; adds, never removes data.
--
-- "New member joined" alerts (boss, 2026-11-29: "can we please make it so we get a notification every time new members
-- join Stayblz"):
--
--   * When someone confirms their sign-up email (or accepts an invitation), every active admin and superadmin account
--     gets a bell alert, and a phone/computer notification where they turned notifications on. Kind 'member', worded
--     by the server like billing and horse alerts. It names the new member and links to their community profile.
--   * Once per account, ever (member_join_alerts), and only for accounts made in the last 14 days, so an older member
--     opening some other email link never shows up as "new".
--
-- RLS on, no browser grants; everything through the service role.

begin;

create table if not exists public.member_join_alerts (
  account_id uuid primary key references public.accounts(id) on delete cascade,
  created_at timestamptz not null default now()
);
alter table public.member_join_alerts enable row level security;
revoke all on table public.member_join_alerts from public, anon, authenticated;
grant all on table public.member_join_alerts to service_role;

-- ---------- Alert kind: 'member' ----------
alter table public.chat_alerts drop constraint if exists chat_alerts_kind_check;
alter table public.chat_alerts add constraint chat_alerts_kind_check check (kind in (
  'message', 'request', 'mention', 'reply', 'reaction', 'group_added', 'friend_request', 'friend_accepted',
  'request_accepted', 'race_entry', 'race_scratch', 'race_result', 'workout', 'billing', 'race_change', 'horse', 'member'));

-- Same as 202611250001, plus 'member' (pushed whenever notifications are on).
create or replace function public.chat_alert_allowed(n public.notification_settings, p_kind text) returns boolean
language sql stable set search_path = '' as $$
  select coalesce(n.enabled, false) and case
    when p_kind in ('message', 'group_added') then n.chat_messages
    when p_kind in ('request', 'friend_request', 'friend_accepted', 'request_accepted') then n.chat_requests
    when p_kind in ('mention', 'reply') then n.chat_mentions
    when p_kind = 'reaction' then n.chat_reactions
    when p_kind in ('race_entry', 'race_scratch', 'race_result', 'workout', 'billing', 'race_change', 'horse', 'member') then true
    else false end
$$;

-- Same as 202611250001, plus 'member' among the kinds only newer apps show (racing=1).
create or replace function public.chat_alerts_list(p_user uuid, p_since timestamptz, p_limit integer,
  p_racing boolean default false) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'items', coalesce((select jsonb_agg(public.chat_alert_out(a) order by a.created_at desc)
      from public.chat_alerts a
      where a.id in (
        select b.id from public.chat_alerts b
        where b.user_id = p_user and (p_since is null or b.created_at > p_since)
          and (coalesce(p_racing, false) or b.kind not in ('race_entry', 'race_scratch', 'race_result', 'workout', 'billing', 'race_change', 'horse', 'member'))
          and (b.chat_kind is distinct from 'team' or exists (
            select 1 from public.stable_memberships sm where sm.stable_id = b.stable_id and sm.user_id = p_user))
        order by b.created_at desc limit least(greatest(coalesce(p_limit, 30), 1), 50))), '[]'),
    'unread', (select count(*) from public.chat_alerts a where a.user_id = p_user and a.read_at is null
      and (coalesce(p_racing, false) or a.kind not in ('race_entry', 'race_scratch', 'race_result', 'workout', 'billing', 'race_change', 'horse', 'member'))
      and (a.chat_kind is distinct from 'team' or exists (
        select 1 from public.stable_memberships sm where sm.stable_id = a.stable_id and sm.user_id = p_user))))
$$;

-- Saves the "joined" alert for every active admin/superadmin (never the new member) and returns {alerts, targets}
-- for push (lib/memberAlerts.ts). Nothing happens for an unknown, suspended or older account, or a second time.
create or replace function public.member_joined_alert(p_account uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare who text; u uuid; new_id uuid; alerts jsonb := '[]';
begin
  if p_account is null or not exists (
    select 1 from public.accounts a where a.id = p_account and a.status = 'active' and a.created_at > now() - interval '14 days') then
    return jsonb_build_object('alerts', '[]'::jsonb, 'targets', '[]'::jsonb);
  end if;
  insert into public.member_join_alerts (account_id) values (p_account) on conflict do nothing;
  if not found then return jsonb_build_object('alerts', '[]'::jsonb, 'targets', '[]'::jsonb); end if;
  who := coalesce(nullif(btrim((select concat_ws(' ', a.first_name, a.last_name) from public.accounts a where a.id = p_account)), ''),
                  'A new member');
  for u in select a.id from public.accounts a
            where a.platform_role in ('admin', 'superadmin') and a.status = 'active' and a.id <> p_account loop
    insert into public.chat_alerts (user_id, kind, message_id, actor_id, actor_name, chat_title, body, link)
    values (u, 'member', p_account, p_account, left(who, 120), 'New member', left(who || ' just joined Stayblz.', 300),
            '/community/people/' || p_account)
    returning id into new_id;
    delete from public.chat_alerts where user_id = u and (created_at < now() - interval '30 days' or id in (
      select id from public.chat_alerts where user_id = u order by created_at desc offset 200));
    alerts := alerts || (select jsonb_build_array(public.chat_alert_out(x) || jsonb_build_object('userId', x.user_id))
                           from public.chat_alerts x where x.id = new_id);
  end loop;
  return jsonb_build_object('alerts', alerts, 'targets', public.chat_alert_targets(alerts));
end $$;

do $$ declare f text; begin
  foreach f in array array[
    'chat_alert_allowed(public.notification_settings, text)', 'chat_alerts_list(uuid, timestamptz, integer, boolean)',
    'member_joined_alert(uuid)'] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end $$;

notify pgrst, 'reload schema';
commit;
