-- Barn Watch device ingest, dead-man heartbeats, alert attempts, push subscriptions,
-- and daily test schedules. Additive. Not applied by deploy.
-- Until this file is applied, the API keeps this state in process memory.
-- A restart loses that in-memory state.

begin;

create table if not exists public.barn_watch_camera_heartbeats (
  stable_id uuid not null,
  camera_id text not null,
  last_seen timestamptz not null default now(),
  video_ok boolean not null default true,
  last_frame_age_s numeric,
  fps_sampled numeric,
  cpu numeric,
  mem numeric,
  producer_ok boolean,
  producer_status text,
  pending_events integer,
  uptime_s numeric,
  extra jsonb not null default '{}'::jsonb,
  primary key (stable_id, camera_id)
);

create table if not exists public.barn_watch_device_events (
  id uuid primary key default gen_random_uuid(),
  client_event_id text,
  stable_id uuid not null,
  camera_id text not null,
  event_ts timestamptz not null,
  type text not null,
  severity text not null check (severity in ('info', 'warn', 'warning', 'critical', 'high', 'normal')),
  details jsonb,
  snapshot_jpeg bytea,
  snapshot_url text,
  snapshot_ref text,
  test boolean not null default false,
  title text,
  acknowledged_by uuid,
  acknowledged_at timestamptz,
  resolved_at timestamptz,
  created_at timestamptz not null default now(),
  unique (stable_id, camera_id, event_ts, type)
);

create unique index if not exists barn_watch_device_events_client_id
  on public.barn_watch_device_events (stable_id, client_event_id)
  where client_event_id is not null;

create table if not exists public.barn_watch_alert_attempts (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null,
  stable_id uuid not null,
  channel text not null check (channel in ('in_app', 'push', 'sms', 'call')),
  recipient_user_id uuid,
  provider_id text,
  status text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.barn_watch_push_subscriptions (
  endpoint text primary key,
  user_id uuid not null,
  p256dh text not null,
  auth text not null,
  created_at timestamptz not null default now()
);

create table if not exists public.barn_watch_test_schedules (
  stable_id uuid primary key,
  enabled boolean not null default false,
  time_hhmm text not null default '20:00',
  timezone text not null default 'America/Denver',
  last_run_day text,
  updated_at timestamptz not null default now()
);

create table if not exists public.barn_watch_test_runs (
  event_id uuid primary key,
  stable_id uuid not null,
  started_at timestamptz not null default now(),
  acked boolean not null default false,
  acked_by uuid,
  acked_at timestamptz
);

alter table public.barn_watch_camera_heartbeats enable row level security;
alter table public.barn_watch_device_events enable row level security;
alter table public.barn_watch_alert_attempts enable row level security;
alter table public.barn_watch_push_subscriptions enable row level security;
alter table public.barn_watch_test_schedules enable row level security;
alter table public.barn_watch_test_runs enable row level security;
revoke all on public.barn_watch_camera_heartbeats from public, anon, authenticated;
revoke all on public.barn_watch_device_events from public, anon, authenticated;
revoke all on public.barn_watch_alert_attempts from public, anon, authenticated;
revoke all on public.barn_watch_push_subscriptions from public, anon, authenticated;
revoke all on public.barn_watch_test_schedules from public, anon, authenticated;
revoke all on public.barn_watch_test_runs from public, anon, authenticated;

commit;
