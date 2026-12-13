-- Stayblz TV "Alert me". Adds tables and a notification category. Does not change existing alerts.
begin;

create table if not exists public.tv_alert_subscriptions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.accounts(id) on delete cascade,
  target_type text not null check (target_type in ('track', 'horse', 'stream', 'show', 'all_live')),
  target_id text not null default '' check (char_length(target_id) <= 120),
  heads_up boolean not null default false,
  starts_at timestamptz,
  created_at timestamptz not null default now(),
  unique (user_id, target_type, target_id)
);

create table if not exists public.tv_alert_preferences (
  user_id uuid primary key references public.accounts(id) on delete cascade,
  timezone text not null default 'America/Denver' check (char_length(timezone) between 1 and 64),
  live_during_quiet boolean not null default false,
  updated_at timestamptz not null default now()
);

create table if not exists public.tv_alert_deliveries (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.accounts(id) on delete cascade,
  alert_type text not null check (alert_type in ('live', 'card', 'stream_start', 'stream_heads_up', 'workout', 'replay')),
  target_type text not null,
  target_id text not null default '',
  title text not null,
  body text not null,
  link text not null,
  bundle_count int not null default 1 check (bundle_count >= 1),
  status text not null check (status in ('queued', 'sent', 'opened')),
  send_after timestamptz,
  sent_at timestamptz,
  opened_at timestamptz,
  ref text not null check (char_length(ref) <= 160),
  created_at timestamptz not null default now(),
  unique (user_id, ref)
);
create index if not exists tv_alert_deliveries_status on public.tv_alert_deliveries (status, send_after);

insert into public.notification_categories (key, label, description, sort, default_level, min_level, own_switches, audience) values
  ('tv', 'TV alerts', 'Stayblz TV: a track goes live, a stream you asked about starts, a confirmed workout, or a new replay.', 75, 'all', 'off', false, 'everyone')
on conflict (key) do update set label = excluded.label, description = excluded.description, sort = excluded.sort,
  default_level = excluded.default_level, min_level = excluded.min_level;

insert into public.notification_kinds (kind, category, legacy) values
  ('tv_alert', 'tv', false)
on conflict (kind) do update set category = excluded.category, legacy = excluded.legacy;

alter table public.tv_alert_subscriptions enable row level security;
alter table public.tv_alert_preferences enable row level security;
alter table public.tv_alert_deliveries enable row level security;
revoke all on public.tv_alert_subscriptions, public.tv_alert_preferences, public.tv_alert_deliveries from public, anon, authenticated;
grant select, insert, update, delete on public.tv_alert_subscriptions, public.tv_alert_preferences, public.tv_alert_deliveries to service_role;

notify pgrst, 'reload schema';
commit;
