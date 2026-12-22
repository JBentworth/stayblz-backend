-- Alerts default on for every member. Additive. Apply after 202612290001_alert_engagement.sql.
-- Missing preference rows count as opted in for the bell, push (when a device is registered), and email.
-- SMS stays off until the member opts in with a verified phone.
-- Existing rows a member already saved are left as they are, including an explicit off.
-- Safe to re-run.

begin;

alter table public.notification_settings alter column enabled set default true;
alter table public.racing_preferences alter column email_enabled set default true;
alter table public.alert_prefs alter column live_racing set default true;

update public.notification_categories
   set default_level = 'all',
       description = case key
         when 'news' then 'New posts on the Updates page: new features and fixes.'
         when 'weekly_racing_digest' then 'A Monday summary of real entries, results, and stakes or auction dates for horses you follow.'
         when 'onboarding_return' then 'A Day 1 and Day 3 reminder to finish Getting Started. In the app and on your phone. Never a text.'
         else description
       end
 where key in ('news', 'weekly_racing_digest', 'onboarding_return')
   and default_level <> 'all';

create or replace function public.notification_settings_get(p_user uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'enabled', coalesce(s.enabled, true),
    'chatMessages', coalesce(s.chat_messages, true),
    'chatRequests', coalesce(s.chat_requests, true),
    'chatMentions', coalesce(s.chat_mentions, true),
    'chatReactions', coalesce(s.chat_reactions, true),
    'paddockCalls', coalesce(s.paddock_calls, true),
    'previews', coalesce(s.previews, true),
    'sound', coalesce(s.sound, true),
    'promptedAt', s.prompted_at,
    'devices', (select count(*) from public.push_subscriptions p where p.user_id = p_user))
  from (select 1) x left join public.notification_settings s on s.user_id = p_user
$$;

create or replace function public.chat_alert_allowed(n public.notification_settings, p_kind text) returns boolean
language sql stable set search_path = '' as $$
  select coalesce(n.enabled, true) and case
    when p_kind in ('message', 'group_added') then coalesce(n.chat_messages, true)
    when p_kind in ('request', 'friend_request', 'friend_accepted', 'request_accepted') then coalesce(n.chat_requests, true)
    when p_kind in ('mention', 'reply') then coalesce(n.chat_mentions, true)
    when p_kind = 'reaction' then coalesce(n.chat_reactions, true)
    when p_kind = 'call' then coalesce(n.paddock_calls, true)
    else public.notification_level(n.categories, p_kind) = 'all' end
$$;

create or replace function public.chat_alert_targets(p_alerts jsonb) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'userId', p.user_id, 'endpoint', p.endpoint, 'p256dh', p.p256dh, 'auth', p.auth,
           'previews', coalesce(n.previews, true), 'alertId', a ->> 'id') order by p.created_at desc), '[]')
  from jsonb_array_elements(coalesce(p_alerts, '[]')) a
  left join public.notification_settings n on n.user_id = (a ->> 'userId')::uuid
  join public.push_subscriptions p on p.user_id = (a ->> 'userId')::uuid
  where public.chat_alert_allowed(n, a ->> 'kind')
$$;

create or replace function public.notify_everyone(p_kind text, p_title text, p_body text, p_link text, p_ref text)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare saved integer; targets jsonb;
begin
  if not exists (select 1 from public.notification_kinds k join public.notification_categories c on c.key = k.category
                  where k.kind = p_kind and c.key = 'news') then raise exception 'unknown_alert_kind'; end if;
  if coalesce(btrim(p_body), '') = '' or p_ref is null then raise exception 'invalid_alert'; end if;
  if p_link is not null and (p_link !~ '^/[A-Za-z0-9]' or length(p_link) > 300) then p_link := null; end if;
  with fresh as (
    insert into public.chat_alerts (user_id, kind, actor_name, chat_title, body, link, ref)
    select a.id, p_kind, 'Stayblz', left(nullif(btrim(p_title), ''), 120), left(btrim(p_body), 300), p_link, left(p_ref, 160)
      from public.accounts a
      left join public.notification_settings s on s.user_id = a.id
     where a.status = 'active'
       and public.notification_level(coalesce(s.categories, '{}'::jsonb), p_kind) <> 'off'
       and not exists (select 1 from public.chat_alerts x where x.user_id = a.id and x.kind = p_kind and x.ref = p_ref)
    returning id, user_id
  )
  select count(*), coalesce(jsonb_agg(jsonb_build_object('userId', p.user_id, 'endpoint', p.endpoint, 'p256dh', p.p256dh,
           'auth', p.auth, 'alertId', f.id)), '[]')
    into saved, targets
    from fresh f
    left join public.notification_settings n on n.user_id = f.user_id
    left join public.push_subscriptions p on p.user_id = f.user_id and public.chat_alert_allowed(n, p_kind);
  select coalesce(jsonb_agg(t), '[]') into targets from jsonb_array_elements(targets) t where t ->> 'endpoint' is not null;
  return jsonb_build_object('saved', coalesce(saved, 0), 'targets', targets);
end $$;

notify pgrst, 'reload schema';
commit;
