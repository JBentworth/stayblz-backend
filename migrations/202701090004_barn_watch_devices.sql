-- Barn Watch device pairing, discovery, and added cameras.
-- Additive. Not applied by deploy. Runtime keeps this state in memory until this file is applied.

begin;

create table if not exists public.barn_watch_devices (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid not null,
  name text not null,
  hw_info jsonb not null default '{}'::jsonb,
  key_hash text not null unique,
  paired_at timestamptz not null default now(),
  last_seen_at timestamptz
);

create table if not exists public.barn_watch_discovered_cameras (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid not null,
  ip text,
  mac text,
  model text,
  manufacturer text,
  rtsp_ok boolean not null default false,
  onvif_ok boolean not null default false,
  needs_credentials boolean not null default false,
  added_camera_id text,
  seen_at timestamptz not null default now()
);

create table if not exists public.barn_watch_added_cameras (
  stable_id uuid not null,
  camera_id text not null,
  name text not null,
  discovered_id uuid,
  username_enc text,
  password_enc text,
  primary key (stable_id, camera_id)
);

alter table public.barn_watch_devices enable row level security;
alter table public.barn_watch_discovered_cameras enable row level security;
alter table public.barn_watch_added_cameras enable row level security;
revoke all on public.barn_watch_devices from public, anon, authenticated;
revoke all on public.barn_watch_discovered_cameras from public, anon, authenticated;
revoke all on public.barn_watch_added_cameras from public, anon, authenticated;

commit;
