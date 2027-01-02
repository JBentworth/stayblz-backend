-- Barn Watch self-serve pairing, Barn Bridge devices, recorder channels, and added cameras.
-- Additive. Uses the 202701090004 tables. Deploy does not apply this file.
-- 024 is reserved for open PR #636. Until this file is applied, self-serve state
-- stays in process memory when BARN_WATCH_SELF_SERVE=on, and a restart loses it.
-- Recorder logins are never stored. username_enc and password_enc stay unused.

begin;

create table if not exists public.barn_watch_pairing_codes (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid not null,
  code_hash text not null unique,
  created_by uuid,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_at timestamptz,
  used_device_id uuid
);

create index if not exists barn_watch_pairing_codes_barn_idx
  on public.barn_watch_pairing_codes (stable_id, expires_at desc);

alter table public.barn_watch_devices
  add column if not exists revoked_at timestamptz,
  add column if not exists revoked_by uuid;

alter table public.barn_watch_discovered_cameras
  add column if not exists recorder_id text,
  add column if not exists channel_number integer,
  add column if not exists battery boolean not null default false,
  add column if not exists foal_watch_suitable boolean not null default true,
  add column if not exists device_id uuid;

alter table public.barn_watch_added_cameras
  add column if not exists mode text not null default 'watch',
  add column if not exists status text not null default 'live',
  add column if not exists recorder_id text,
  add column if not exists channel_number integer,
  add column if not exists model text,
  add column if not exists battery boolean not null default false,
  add column if not exists stream_source text not null default 'bridge',
  add column if not exists bridge_device_id uuid,
  add column if not exists stream_name text,
  add column if not exists removed_at timestamptz,
  add column if not exists created_at timestamptz not null default now(),
  add column if not exists updated_at timestamptz not null default now();

create table if not exists public.barn_watch_capacity_notices (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid not null,
  camera_id text not null,
  message text not null,
  created_at timestamptz not null default now(),
  dismissed_at timestamptz
);

create index if not exists barn_watch_capacity_notices_barn_idx
  on public.barn_watch_capacity_notices (stable_id, created_at desc);

create index if not exists barn_watch_added_cameras_live_idx
  on public.barn_watch_added_cameras (stable_id)
  where removed_at is null;

alter table public.barn_watch_pairing_codes enable row level security;
alter table public.barn_watch_capacity_notices enable row level security;
revoke all on public.barn_watch_pairing_codes from public, anon, authenticated;
revoke all on public.barn_watch_capacity_notices from public, anon, authenticated;
grant select, insert, update, delete on public.barn_watch_pairing_codes to service_role;
grant select, insert, update, delete on public.barn_watch_capacity_notices to service_role;
grant select, insert, update, delete on public.barn_watch_devices to service_role;
grant select, insert, update, delete on public.barn_watch_discovered_cameras to service_role;
grant select, insert, update, delete on public.barn_watch_added_cameras to service_role;

notify pgrst, 'reload schema';

commit;
