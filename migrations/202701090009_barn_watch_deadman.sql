-- Barn Watch dead-man heartbeats, per-camera watch state, last delivered events,
-- and outage dedupe. Additive. Independent of earlier Barn Watch tables so a
-- process restart can reload watcher health even if older ingest tables are absent.

begin;

create table if not exists public.barn_watch_device_heartbeats (
  stable_id uuid not null,
  device_id text not null default 'env',
  last_seen timestamptz not null default now(),
  extra jsonb not null default '{}'::jsonb,
  primary key (stable_id, device_id)
);

create table if not exists public.barn_watch_camera_watch_state (
  stable_id uuid not null,
  camera_id text not null,
  last_seen timestamptz not null default now(),
  video_ok boolean not null default true,
  status text,
  unhealthy_since timestamptz,
  last_frame_age_s numeric,
  last_event_at timestamptz,
  last_event_type text,
  extra jsonb not null default '{}'::jsonb,
  primary key (stable_id, camera_id)
);

create table if not exists public.barn_watch_last_events (
  stable_id uuid primary key,
  camera_id text,
  event_type text,
  delivered_at timestamptz not null default now()
);

create table if not exists public.barn_watch_watch_outages (
  stable_id uuid not null,
  target_id text not null,
  reason text not null,
  opened_at timestamptz not null default now(),
  last_alert_at timestamptz not null default now(),
  event_id uuid,
  resolved_at timestamptz,
  primary key (stable_id, target_id)
);

create table if not exists public.barn_watch_watch_armed (
  stable_id uuid primary key,
  armed_at timestamptz not null default now()
);

alter table public.barn_watch_device_heartbeats enable row level security;
alter table public.barn_watch_camera_watch_state enable row level security;
alter table public.barn_watch_last_events enable row level security;
alter table public.barn_watch_watch_outages enable row level security;
alter table public.barn_watch_watch_armed enable row level security;
revoke all on public.barn_watch_device_heartbeats from public, anon, authenticated;
revoke all on public.barn_watch_camera_watch_state from public, anon, authenticated;
revoke all on public.barn_watch_last_events from public, anon, authenticated;
revoke all on public.barn_watch_watch_outages from public, anon, authenticated;
revoke all on public.barn_watch_watch_armed from public, anon, authenticated;

commit;
