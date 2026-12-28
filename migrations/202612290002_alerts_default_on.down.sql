-- Rollback for 202612290002_alerts_default_on.sql. Restores the earlier off-by-default reads.
-- Does not rewrite preference rows members already saved.
begin;

alter table public.notification_settings alter column enabled set default false;
alter table public.racing_preferences alter column email_enabled set default false;
alter table public.alert_prefs alter column live_racing set default false;

update public.notification_categories set default_level = 'bell' where key = 'news';
update public.notification_categories set default_level = 'off' where key in ('weekly_racing_digest', 'onboarding_return');

create or replace function public.notification_settings_get(p_user uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'enabled', coalesce(s.enabled, false),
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
  select coalesce(n.enabled, false) and case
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
           'previews', n.previews, 'alertId', a ->> 'id') order by p.created_at desc), '[]')
  from jsonb_array_elements(coalesce(p_alerts, '[]')) a
  join public.notification_settings n on n.user_id = (a ->> 'userId')::uuid
  join public.push_subscriptions p on p.user_id = n.user_id
  where public.chat_alert_allowed(n, a ->> 'kind')
$$;

notify pgrst, 'reload schema';
commit;
