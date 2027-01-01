-- Barn Watch settings that must survive a process restart:
-- extra monitoring columns, settings audit, pending escalations, and daily test schedules.
-- Additive. Independent of 008/010/011. Extends the already-applied 003 monitoring table.
-- Does not insert, update, or backfill camera modes or severity caps.
-- Existing rows keep their current mode. severity_overrides stays empty until a
-- later save writes the live camera settings. Foaling Stall 1 down_long is not capped.
-- Deploy does not apply this file. Until it is applied, the API still writes the
-- original 003 columns so a camera mode can survive a restart.

begin;

alter table public.barn_watch_monitoring
  add column if not exists watchdog_enabled boolean;

alter table public.barn_watch_monitoring
  add column if not exists severity_overrides jsonb not null default '{}'::jsonb;

alter table public.barn_watch_monitoring
  add column if not exists updated_by uuid;

create table if not exists public.barn_watch_settings_audit (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid not null,
  camera_id text,
  actor_user_id uuid,
  source text not null,
  old_value jsonb,
  new_value jsonb,
  created_at timestamptz not null default now()
);

create index if not exists barn_watch_settings_audit_barn_camera
  on public.barn_watch_settings_audit (stable_id, camera_id, created_at desc);

create table if not exists public.barn_watch_escalations (
  event_id uuid primary key,
  stable_id uuid not null,
  camera_id text not null,
  camera_name text not null default '',
  barn_name text not null default '',
  type text not null,
  test boolean not null default false,
  message text not null default '',
  step integer not null default 1,
  sms_round integer not null default 0,
  acknowledged boolean not null default false,
  acknowledged_by uuid,
  acknowledged_via text,
  next_fire_at timestamptz,
  started_at timestamptz not null default now(),
  call_round integer not null default 1,
  call_index integer not null default 0,
  calling_user_id uuid,
  call_control_id text,
  texted jsonb not null default '{}'::jsonb,
  event_snapshot jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

create index if not exists barn_watch_escalations_open
  on public.barn_watch_escalations (stable_id, acknowledged)
  where acknowledged = false;

alter table public.barn_watch_settings_audit enable row level security;
alter table public.barn_watch_escalations enable row level security;
revoke all on public.barn_watch_settings_audit from public, anon, authenticated;
revoke all on public.barn_watch_escalations from public, anon, authenticated;

commit;
