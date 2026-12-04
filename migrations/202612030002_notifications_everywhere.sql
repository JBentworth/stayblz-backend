-- LOCAL until a release is approved. Apply after 202612030001_billing_processor_ready.sql. Safe to re-run; adds, never
-- removes data.
--
-- Notifications everywhere (user, 2026-12-03: "every part of Stayblz that needs a notification … only what's theirs …
-- a setting for every user … adapt to future features … work on iPhone").
--
--   * notification_categories + notification_kinds: the one list of what Stayblz can tell people about. chat_alerts.kind
--     now references notification_kinds, so a new feature adds a row here instead of rewriting a check constraint and
--     three functions. Guide: docs/notifications.md.
--   * notification_settings.categories: per category "all" (device + bell), "bell" (bell only) or "off" (nothing).
--     Chat and calls keep their own switches. Account security can't be lowered; billing can't be turned off.
--   * notify_people(): the single way a feature saves alerts for named people. It only reaches active accounts, never
--     the person who did it, staff-only kinds only reach admins, "off" saves nothing, and a ref makes it once only.
--     Returns {alerts, targets} for Web Push (lib/notify.ts). notify_everyone(): Stayblz news to every active member.
--   * chat_alerts_list(..., p_all): newer apps get every kind (older open tabs keep getting only the kinds they know);
--     a category set to "off" is hidden from the bell everywhere.
--
-- RLS on, no browser grants; everything through the service role.

begin;

-- ---------- The registry ----------
create table if not exists public.notification_categories (
  key text primary key check (key ~ '^[a-z][a-z_]{1,29}$'),
  label text not null check (length(label) between 1 and 60),
  description text not null check (length(description) between 1 and 300),
  sort integer not null default 100,
  default_level text not null check (default_level in ('all', 'bell', 'off')),
  -- The lowest level a person may choose ('all' = can't be lowered).
  min_level text not null default 'off' check (min_level in ('all', 'bell', 'off')),
  -- Chat and calls are set with their own switches (Stayblz Chat / Stayblz Paddock), not a level.
  own_switches boolean not null default false,
  -- 'staff' = only admins and superadmins ever get these (and see the setting).
  audience text not null default 'everyone' check (audience in ('everyone', 'staff'))
);
create table if not exists public.notification_kinds (
  kind text primary key check (kind ~ '^[a-z][a-z_]{1,29}$'),
  category text not null references public.notification_categories(key),
  -- Shown to apps from before this release (they ask with racing=1 and only draw these kinds).
  legacy boolean not null default false
);

insert into public.notification_categories (key, label, description, sort, default_level, min_level, own_switches, audience) values
  ('chat', 'Stayblz Chat', 'Messages, requests, mentions, replies and reactions.', 10, 'all', 'off', true, 'everyone'),
  ('calls', 'Calls and meetings', 'Stayblz Paddock calls, missed calls and meeting invitations.', 20, 'all', 'off', true, 'everyone'),
  ('security', 'Account security', 'A sign-in from a new device, a changed password, 2-step login turned on or off. Always on, so you hear about anything you didn''t do.', 30, 'all', 'all', false, 'everyone'),
  ('billing', 'Billing and payments', 'Bills, receipts, failed or upcoming charges, refunds and payouts.', 40, 'all', 'bell', false, 'everyone'),
  ('stables', 'Your stables', 'Invitations, people joining or leaving your team, role changes and hand-overs.', 50, 'all', 'off', false, 'everyone'),
  ('horses', 'My horses', 'Co-owner invitations, an owner''s edits and changes waiting for your approval.', 60, 'all', 'off', false, 'everyone'),
  ('racing', 'Racing you follow', 'Entries, scratches, results and workouts for horses and people you follow. Choose which ones in My racing.', 70, 'all', 'off', false, 'everyone'),
  ('community', 'Community', 'Likes and comments on your posts.', 80, 'all', 'off', false, 'everyone'),
  ('stallions', 'Stallions', 'Answers to your breeding requests, and news about your stallion listings.', 90, 'all', 'off', false, 'everyone'),
  ('marketplace', 'Marketplace', 'News about your Marketplace listings.', 100, 'all', 'off', false, 'everyone'),
  ('news', 'Stayblz news', 'New posts on the Updates page: new features and fixes.', 110, 'bell', 'off', false, 'everyone'),
  ('admin', 'For admins', 'Someone new joined Stayblz.', 120, 'all', 'off', false, 'staff')
on conflict (key) do update set label = excluded.label, description = excluded.description, sort = excluded.sort,
  default_level = excluded.default_level, min_level = excluded.min_level, own_switches = excluded.own_switches,
  audience = excluded.audience;

insert into public.notification_kinds (kind, category, legacy) values
  ('message', 'chat', true), ('request', 'chat', true), ('mention', 'chat', true), ('reply', 'chat', true),
  ('reaction', 'chat', true), ('group_added', 'chat', true), ('friend_request', 'chat', true),
  ('friend_accepted', 'chat', true), ('request_accepted', 'chat', true),
  ('race_entry', 'racing', true), ('race_scratch', 'racing', true), ('race_result', 'racing', true),
  ('workout', 'racing', true), ('race_change', 'racing', true),
  ('billing', 'billing', true), ('horse', 'horses', true), ('member', 'admin', true),
  ('call', 'calls', false), ('security', 'security', false), ('stable', 'stables', false),
  ('community', 'community', false), ('stallion', 'stallions', false), ('marketplace', 'marketplace', false),
  ('news', 'news', false)
on conflict (kind) do update set category = excluded.category, legacy = excluded.legacy;

do $$ declare t text; begin
  foreach t in array array['notification_categories', 'notification_kinds'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
    execute format('grant select on public.%I to service_role', t);
  end loop;
end $$;

-- ---------- Alerts follow the registry ----------
alter table public.chat_alerts drop constraint if exists chat_alerts_kind_check;
alter table public.chat_alerts drop constraint if exists chat_alerts_kind_fkey;
alter table public.chat_alerts add constraint chat_alerts_kind_fkey foreign key (kind) references public.notification_kinds(kind);
-- What an alert is about, so it is saved once only (e.g. 'invite:<id>', 'post-like:<post>:<person>').
alter table public.chat_alerts add column if not exists ref text check (ref is null or length(ref) <= 160);
create index if not exists chat_alerts_ref on public.chat_alerts (user_id, kind, ref) where ref is not null;

alter table public.notification_settings add column if not exists categories jsonb not null default '{}'::jsonb;
do $$ begin
  alter table public.notification_settings add constraint notification_settings_categories_object
    check (jsonb_typeof(categories) = 'object' and octet_length(categories::text) <= 2000);
exception when duplicate_object then null; end $$;

-- A person's level for a kind: their choice for its category (never below the category's minimum), else the default.
create or replace function public.notification_level(p_prefs jsonb, p_kind text) returns text
language sql stable set search_path = '' as $$
  select coalesce((
    select case
      when array_position(array['off', 'bell', 'all'], x.chosen) is null then c.default_level
      when array_position(array['off', 'bell', 'all'], x.chosen) < array_position(array['off', 'bell', 'all'], c.min_level)
        then c.min_level
      else x.chosen end
    from public.notification_kinds k
    join public.notification_categories c on c.key = k.category
    cross join lateral (select case when c.own_switches then c.default_level
                                    else coalesce(p_prefs ->> c.key, c.default_level) end as chosen) x
    where k.kind = p_kind), 'off')
$$;

-- Push (device) for a saved alert. Chat and calls follow their own switches; everything else its category level.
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

-- Same as 202611190004, plus the alert's category (the app picks its icon and setting from it).
create or replace function public.chat_alert_out(a public.chat_alerts) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'id', a.id, 'kind', a.kind, 'chatKind', a.chat_kind, 'chatId', a.conversation_id, 'messageId', a.message_id,
    'stableId', a.stable_id, 'actorId', a.actor_id, 'actorName', a.actor_name, 'title', a.chat_title,
    'group', a.is_group, 'body', a.body, 'emoji', a.emoji, 'attachment', a.attachment, 'count', a.count,
    'link', a.link, 'at', a.created_at, 'read', a.read_at is not null,
    'category', (select k.category from public.notification_kinds k where k.kind = a.kind))
$$;

-- Which saved alerts a person's app shows. p_all: this app draws every kind. p_racing (older apps): the kinds they knew.
-- Neither: Stayblz Chat only. A category set to "off" never shows. Team chat alerts only while you're on that team.
create or replace function public.chat_alert_visible(a public.chat_alerts, p_prefs jsonb, p_racing boolean, p_all boolean)
returns boolean
language sql stable set search_path = '' as $$
  select exists (
    select 1 from public.notification_kinds k
    where k.kind = a.kind
      and (coalesce(p_all, false) or (coalesce(p_racing, false) and k.legacy) or k.category = 'chat')
      and public.notification_level(p_prefs, a.kind) <> 'off')
    and (a.chat_kind is distinct from 'team' or exists (
      select 1 from public.stable_memberships sm where sm.stable_id = a.stable_id and sm.user_id = a.user_id))
$$;

drop function if exists public.chat_alerts_list(uuid, timestamptz, integer, boolean);
create or replace function public.chat_alerts_list(p_user uuid, p_since timestamptz, p_limit integer,
  p_racing boolean default false, p_all boolean default false) returns jsonb
language sql stable security definer set search_path = '' as $$
  with prefs as (
    select coalesce((select s.categories from public.notification_settings s where s.user_id = p_user), '{}'::jsonb) as p
  )
  select jsonb_build_object(
    'items', coalesce((select jsonb_agg(public.chat_alert_out(a) order by a.created_at desc)
      from public.chat_alerts a
      where a.id in (
        select b.id from public.chat_alerts b, prefs
        where b.user_id = p_user and (p_since is null or b.created_at > p_since)
          and public.chat_alert_visible(b, prefs.p, p_racing, p_all)
        order by b.created_at desc limit least(greatest(coalesce(p_limit, 30), 1), 50))), '[]'),
    'unread', (select count(*) from public.chat_alerts a, prefs where a.user_id = p_user and a.read_at is null
      and public.chat_alert_visible(a, prefs.p, p_racing, p_all)))
$$;

-- ---------- Sending ----------
-- Saves one alert per person and returns {alerts: [chat_alert_out + userId], targets: [push devices]}.
--   p_kind   a registered kind (not Stayblz Chat's own kinds: those come from chat_notify)
--   p_users  who it is for; only active accounts, never p_actor, staff-only kinds only for admins, and "off" skips
--   p_ref    optional: the same (person, kind, ref) is saved once only
--   "{actor}" in the title or body becomes the actor's name (push only carries the title and body)
create or replace function public.notify_people(p_kind text, p_users uuid[], p_actor uuid, p_title text, p_body text,
  p_link text, p_ref text default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare cat public.notification_categories; who text; u uuid; new_id uuid; alerts jsonb := '[]';
begin
  select c.* into cat from public.notification_kinds k join public.notification_categories c on c.key = k.category
   where k.kind = p_kind;
  if cat.key is null or cat.key = 'chat' then raise exception 'unknown_alert_kind'; end if;
  if coalesce(btrim(p_body), '') = '' then raise exception 'invalid_alert'; end if;
  if p_link is not null and (p_link !~ '^/[A-Za-z0-9]' or length(p_link) > 300) then p_link := null; end if;
  who := coalesce(nullif(btrim((select concat_ws(' ', a.first_name, a.last_name) from public.accounts a
                                 where a.id = p_actor)), ''), 'Stayblz');
  for u in
    select a.id from public.accounts a
     where a.id = any(coalesce(p_users, '{}')) and a.status = 'active' and a.id is distinct from p_actor
       and (cat.audience = 'everyone' or a.platform_role in ('admin', 'superadmin'))
     limit 500
  loop
    if public.notification_level(coalesce((select s.categories from public.notification_settings s where s.user_id = u),
                                          '{}'::jsonb), p_kind) = 'off' then continue; end if;
    if p_ref is not null and exists (select 1 from public.chat_alerts x where x.user_id = u and x.kind = p_kind and x.ref = p_ref)
      then continue; end if;
    insert into public.chat_alerts (user_id, kind, actor_id, actor_name, chat_title, body, link, ref)
    values (u, p_kind, p_actor, left(who, 120), left(nullif(btrim(replace(p_title, '{actor}', who)), ''), 120),
            left(btrim(replace(p_body, '{actor}', who)), 300), p_link, left(p_ref, 160))
    returning id into new_id;
    delete from public.chat_alerts where user_id = u and (created_at < now() - interval '30 days' or id in (
      select id from public.chat_alerts where user_id = u order by created_at desc offset 200));
    alerts := alerts || (select jsonb_build_array(public.chat_alert_out(x) || jsonb_build_object('userId', x.user_id))
                           from public.chat_alerts x where x.id = new_id);
  end loop;
  return jsonb_build_object('alerts', alerts, 'targets', public.chat_alert_targets(alerts));
end $$;

-- Stayblz news for every active member (an Updates post). Once per ref. Returns {saved, targets} for people who chose
-- "device + bell" for news (the default is the bell only, so nobody is woken up by an announcement they didn't ask for).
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
    left join public.notification_settings n on n.user_id = f.user_id and public.chat_alert_allowed(n, p_kind)
    left join public.push_subscriptions p on p.user_id = n.user_id;
  select coalesce(jsonb_agg(t), '[]') into targets from jsonb_array_elements(targets) t where t ->> 'endpoint' is not null;
  return jsonb_build_object('saved', coalesce(saved, 0), 'targets', targets);
end $$;

-- ---------- Settings ----------
-- The categories this person can set, in order, with their current level.
create or replace function public.notification_categories_for(p_user uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'key', c.key, 'label', c.label, 'description', c.description, 'default', c.default_level,
           'min', c.min_level, 'ownSwitches', c.own_switches,
           'level', case when exists (select 1 from public.notification_kinds k where k.category = c.key)
                      then public.notification_level(coalesce(s.categories, '{}'::jsonb),
                        (select k.kind from public.notification_kinds k where k.category = c.key order by k.kind limit 1))
                      else c.default_level end)
           order by c.sort, c.key), '[]')
  from public.notification_categories c
  left join public.notification_settings s on s.user_id = p_user
  where c.audience = 'everyone' or exists (
    select 1 from public.accounts a where a.id = p_user and a.platform_role in ('admin', 'superadmin'))
$$;

-- p_changes: {"community": "bell", "news": "all", …}. Unknown categories, own-switch ones and levels below a
-- category's minimum are refused.
create or replace function public.notification_categories_set(p_user uuid, p_changes jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare k text; v text; c public.notification_categories; merged jsonb;
begin
  if jsonb_typeof(p_changes) <> 'object' or p_changes = '{}'::jsonb then raise exception 'invalid_settings'; end if;
  for k, v in select key, value #>> '{}' from jsonb_each(p_changes) loop
    select * into c from public.notification_categories where key = k;
    if c.key is null or c.own_switches or v is null or v not in ('all', 'bell', 'off')
       or array_position(array['off', 'bell', 'all'], v) < array_position(array['off', 'bell', 'all'], c.min_level)
      then raise exception 'invalid_settings'; end if;
  end loop;
  insert into public.notification_settings (user_id) values (p_user) on conflict (user_id) do nothing;
  update public.notification_settings set categories = categories || p_changes where user_id = p_user
    returning categories into merged;
  return public.notification_categories_for(p_user);
end $$;

do $$ declare f text; begin
  foreach f in array array[
    'notification_level(jsonb, text)', 'chat_alert_allowed(public.notification_settings, text)',
    'chat_alert_out(public.chat_alerts)', 'chat_alert_visible(public.chat_alerts, jsonb, boolean, boolean)',
    'chat_alerts_list(uuid, timestamptz, integer, boolean, boolean)',
    'notify_people(text, uuid[], uuid, text, text, text, text)', 'notify_everyone(text, text, text, text, text)',
    'notification_categories_for(uuid)', 'notification_categories_set(uuid, jsonb)'] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end $$;

notify pgrst, 'reload schema';
commit;
