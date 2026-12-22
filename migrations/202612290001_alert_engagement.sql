-- Engagement alerts: last activity, event log, delivery rules, channel fallback, and push opt-in.
-- Additive. Apply after 202612280014_claim_game_horse_black_type.sql. Safe to re-run.
-- The API answers without these tables (rules no-op, one log line). Deploy does not apply this file.
--
-- accounts.last_active_at is touched at most once per 15 minutes (touch_last_active).
-- app_events stores real product events, including alert deep-link clicks.
-- alert_prefs holds quiet hours, timezone, daily push cap, and live-racing opt-in.
-- alert_deliveries is the send log used for dedupe, daily cap, bundling, and admin metrics.
-- alert_bundles holds similar alerts until the window closes.
-- Consent columns: verified phone, SMS opt-in, email unsubscribe, push_enabled.

begin;

alter table public.accounts add column if not exists last_active_at timestamptz;
alter table public.accounts add column if not exists phone_e164 text;
alter table public.accounts add column if not exists phone_verified_at timestamptz;
alter table public.accounts add column if not exists sms_opt_in_at timestamptz;
alter table public.accounts add column if not exists sms_opt_in_source text;
alter table public.accounts add column if not exists sms_opt_out_at timestamptz;
alter table public.accounts add column if not exists email_unsubscribed_at timestamptz;
alter table public.accounts add column if not exists push_enabled boolean not null default false;
alter table public.accounts add column if not exists push_opt_in_at timestamptz;
alter table public.accounts add column if not exists push_opt_in_source text;

do $$ begin
  alter table public.accounts add constraint accounts_phone_e164_check
    check (phone_e164 is null or phone_e164 ~ '^\+[1-9][0-9]{7,14}$');
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.accounts add constraint accounts_sms_opt_in_source_check
    check (sms_opt_in_source is null or char_length(sms_opt_in_source) between 1 and 40);
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.accounts add constraint accounts_push_opt_in_source_check
    check (push_opt_in_source is null or char_length(push_opt_in_source) between 1 and 40);
exception when duplicate_object then null; end $$;

create index if not exists accounts_last_active_idx on public.accounts (last_active_at) where status = 'active';
create index if not exists accounts_push_enabled_idx on public.accounts (push_enabled) where status = 'active';

create table if not exists public.app_events (
  id bigint generated always as identity primary key,
  user_id uuid references public.accounts(id) on delete set null,
  event text not null check (event ~ '^[a-z][a-z0-9_]{1,59}$'),
  props jsonb not null default '{}'::jsonb check (jsonb_typeof(props) = 'object' and octet_length(props::text) <= 4000),
  created_at timestamptz not null default now()
);
create index if not exists app_events_user_idx on public.app_events (user_id, created_at desc);
create index if not exists app_events_event_idx on public.app_events (event, created_at desc);

create table if not exists public.alert_prefs (
  user_id uuid primary key references public.accounts(id) on delete cascade,
  timezone text not null default 'America/Denver' check (char_length(timezone) between 1 and 64),
  quiet_start smallint not null default 21 check (quiet_start between 0 and 23),
  quiet_end smallint not null default 7 check (quiet_end between 0 and 23),
  daily_push_cap smallint not null default 5 check (daily_push_cap between 0 and 50),
  live_racing boolean not null default false,
  email_categories jsonb not null default '{}'::jsonb check (jsonb_typeof(email_categories) = 'object'),
  updated_at timestamptz not null default now()
);

create table if not exists public.alert_deliveries (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.accounts(id) on delete cascade,
  alert_type text not null check (alert_type ~ '^[a-z][a-z0-9_]{1,39}$'),
  channel text not null check (channel in ('bell', 'push', 'email', 'sms')),
  dedupe_key text not null check (char_length(dedupe_key) between 1 and 160),
  title text,
  body text,
  link text,
  bundled boolean not null default false,
  opened_at timestamptz,
  created_at timestamptz not null default now(),
  unique (user_id, channel, dedupe_key)
);
create index if not exists alert_deliveries_day_idx on public.alert_deliveries (alert_type, created_at desc);
create index if not exists alert_deliveries_user_day_idx on public.alert_deliveries (user_id, channel, created_at desc);

create table if not exists public.alert_bundles (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.accounts(id) on delete cascade,
  bundle_key text not null check (char_length(bundle_key) between 1 and 120),
  alert_type text not null check (alert_type ~ '^[a-z][a-z0-9_]{1,39}$'),
  items jsonb not null default '[]'::jsonb check (jsonb_typeof(items) = 'array'),
  window_ends_at timestamptz not null,
  flushed_at timestamptz,
  created_at timestamptz not null default now()
);
create unique index if not exists alert_bundles_open_idx
  on public.alert_bundles (user_id, bundle_key) where flushed_at is null;
create index if not exists alert_bundles_due_idx on public.alert_bundles (window_ends_at) where flushed_at is null;

create table if not exists public.alert_email_unsubs (
  user_id uuid not null references public.accounts(id) on delete cascade,
  category text not null check (category ~ '^[a-z][a-z0-9_]{1,29}$'),
  unsubscribed_at timestamptz not null default now(),
  primary key (user_id, category)
);

insert into public.notification_categories (key, label, description, sort, default_level, min_level, own_switches, audience) values
  ('live_racing', 'Live racing', 'Stayblz TV going live, and a followed horse close to post.', 72, 'all', 'off', false, 'everyone'),
  ('follows', 'Follows', 'Someone followed your horse, your profile, or your farm.', 74, 'all', 'off', false, 'everyone'),
  ('new_members', 'New on Stayblz', 'A daily note when someone joins who matches you.', 76, 'all', 'off', false, 'everyone'),
  ('welcome', 'Welcome', 'A short welcome series after you join.', 78, 'all', 'off', false, 'everyone'),
  ('horse_added', 'Horses added', 'A horse added by someone you follow, or a foal of a sire or dam you follow.', 82, 'all', 'off', false, 'everyone'),
  ('results_ready', 'Results ready', 'Results posted for a track you viewed or followed today.', 84, 'all', 'off', false, 'everyone'),
  ('win_back', 'Come back', 'A nudge after you have been away, using real horses and results.', 86, 'all', 'off', false, 'everyone'),
  ('week_summary', 'Your week on Stayblz', 'A Monday summary of real activity on Stayblz.', 88, 'all', 'off', false, 'everyone'),
  ('push_nudge', 'Turn on alerts', 'A reminder to turn on Stayblz alerts when they are off.', 90, 'all', 'off', false, 'everyone')
on conflict (key) do update set label = excluded.label, description = excluded.description, sort = excluded.sort,
  default_level = excluded.default_level, min_level = excluded.min_level, own_switches = excluded.own_switches,
  audience = excluded.audience;

insert into public.notification_kinds (kind, category, legacy) values
  ('tv_live', 'live_racing', false),
  ('follow_got', 'follows', false),
  ('new_members', 'new_members', false),
  ('welcome', 'welcome', false),
  ('horse_added', 'horse_added', false),
  ('results_ready', 'results_ready', false),
  ('win_back', 'win_back', false),
  ('week_summary', 'week_summary', false),
  ('push_nudge', 'push_nudge', false)
on conflict (kind) do update set category = excluded.category, legacy = excluded.legacy;

do $$ declare t text; begin
  foreach t in array array['app_events', 'alert_prefs', 'alert_deliveries', 'alert_bundles', 'alert_email_unsubs'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
  end loop;
end $$;
grant usage, select on sequence public.app_events_id_seq to service_role;

create or replace function public.touch_last_active(p_user uuid, p_min_seconds integer default 900)
returns boolean
language plpgsql security definer set search_path = '' as $$
declare updated integer;
begin
  if p_user is null then return false; end if;
  update public.accounts
     set last_active_at = now()
   where id = p_user
     and status = 'active'
     and (last_active_at is null or last_active_at <= now() - make_interval(secs => greatest(coalesce(p_min_seconds, 900), 60)));
  get diagnostics updated = row_count;
  return updated > 0;
end $$;

create or replace function public.alert_set_push_enabled(p_user uuid, p_on boolean, p_source text default null)
returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  if p_user is null then return false; end if;
  update public.accounts
     set push_enabled = coalesce(p_on, false),
         push_opt_in_at = case when coalesce(p_on, false) and push_opt_in_at is null then now() else push_opt_in_at end,
         push_opt_in_source = case
           when coalesce(p_on, false) and (push_opt_in_source is null or push_opt_in_source = '')
             then left(nullif(btrim(coalesce(p_source, '')), ''), 40)
           else push_opt_in_source end
   where id = p_user and status = 'active';
  return found;
end $$;

create or replace function public.alert_set_sms_opt_in(p_user uuid, p_on boolean, p_source text default null)
returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  if p_user is null then return false; end if;
  if coalesce(p_on, false) then
    update public.accounts
       set sms_opt_in_at = coalesce(sms_opt_in_at, now()),
           sms_opt_in_source = left(nullif(btrim(coalesce(p_source, 'settings')), ''), 40),
           sms_opt_out_at = null
     where id = p_user and status = 'active' and phone_verified_at is not null and phone_e164 is not null;
  else
    update public.accounts
       set sms_opt_out_at = now()
     where id = p_user;
  end if;
  return found;
end $$;

create or replace function public.alert_set_phone(p_user uuid, p_phone text, p_verified boolean)
returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  if p_user is null then return false; end if;
  update public.accounts
     set phone_e164 = nullif(btrim(coalesce(p_phone, '')), ''),
         phone_verified_at = case when coalesce(p_verified, false) and nullif(btrim(coalesce(p_phone, '')), '') is not null then now() else phone_verified_at end
   where id = p_user and status = 'active';
  return found;
end $$;

create or replace function public.alert_sms_stop(p_phone text)
returns integer
language plpgsql security definer set search_path = '' as $$
declare n integer;
begin
  update public.accounts
     set sms_opt_out_at = now()
   where phone_e164 = p_phone;
  get diagnostics n = row_count;
  return n;
end $$;

create or replace function public.alert_sms_start(p_phone text)
returns integer
language plpgsql security definer set search_path = '' as $$
declare n integer;
begin
  update public.accounts
     set sms_opt_out_at = null,
         sms_opt_in_at = coalesce(sms_opt_in_at, now()),
         sms_opt_in_source = coalesce(nullif(sms_opt_in_source, ''), 'sms_start')
   where phone_e164 = p_phone
     and phone_verified_at is not null
     and status = 'active';
  get diagnostics n = row_count;
  return n;
end $$;

revoke all on function public.touch_last_active(uuid, integer) from public, anon, authenticated;
revoke all on function public.alert_set_push_enabled(uuid, boolean, text) from public, anon, authenticated;
revoke all on function public.alert_set_sms_opt_in(uuid, boolean, text) from public, anon, authenticated;
revoke all on function public.alert_set_phone(uuid, text, boolean) from public, anon, authenticated;
revoke all on function public.alert_sms_stop(text) from public, anon, authenticated;
revoke all on function public.alert_sms_start(text) from public, anon, authenticated;
grant execute on function public.touch_last_active(uuid, integer) to service_role;
grant execute on function public.alert_set_push_enabled(uuid, boolean, text) to service_role;
grant execute on function public.alert_set_sms_opt_in(uuid, boolean, text) to service_role;
grant execute on function public.alert_set_phone(uuid, text, boolean) to service_role;
grant execute on function public.alert_sms_stop(text) to service_role;
grant execute on function public.alert_sms_start(text) to service_role;

notify pgrst, 'reload schema';
commit;
