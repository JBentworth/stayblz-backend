-- Barn Watch worker heartbeats and merged cross-worker alerts. Additive.

begin;

create table if not exists public.barn_watch_worker_heartbeats (
  stable_id uuid not null,
  camera_id text not null,
  worker_id text not null,
  last_seen timestamptz not null default now(),
  video_ok boolean not null default true,
  status text,
  unhealthy_since timestamptz,
  primary key (stable_id, camera_id, worker_id)
);

create table if not exists public.barn_watch_alert_merges (
  stable_id uuid not null,
  camera_id text not null,
  event_type text not null,
  event_id uuid not null,
  severity text not null,
  opened_at timestamptz not null default now(),
  workers jsonb not null default '[]'::jsonb,
  primary key (stable_id, camera_id, event_type)
);

create table if not exists public.barn_watch_worker_notices (
  stable_id uuid not null,
  worker_id text not null,
  noticed_at timestamptz not null default now(),
  primary key (stable_id, worker_id)
);

alter table public.barn_watch_worker_heartbeats enable row level security;
alter table public.barn_watch_alert_merges enable row level security;
alter table public.barn_watch_worker_notices enable row level security;
revoke all on public.barn_watch_worker_heartbeats from public, anon, authenticated;
revoke all on public.barn_watch_alert_merges from public, anon, authenticated;
revoke all on public.barn_watch_worker_notices from public, anon, authenticated;

commit;
