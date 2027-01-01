-- Barn Watch stall pause, first-tap quieting, rollup windows, and alert-action audit.
-- Additive. Independent of 008-012, 015, and 016. Deploy does not apply this file.
-- Until it is applied, pause/quiet/rollup stay in process memory and a restart loses them.
-- Event history still uses barn_watch_device_events. Extra event columns are additive.

begin;

alter table public.barn_watch_device_events
  add column if not exists suppressed_reason text;

alter table public.barn_watch_device_events
  add column if not exists alert_action text;

alter table public.barn_watch_device_events
  add column if not exists alert_action_by uuid;

alter table public.barn_watch_device_events
  add column if not exists alert_action_at timestamptz;

alter table public.barn_watch_device_events
  add column if not exists rollup_count integer not null default 1;

alter table public.barn_watch_device_events
  add column if not exists rollup_since timestamptz;

alter table public.barn_watch_device_events
  add column if not exists rollup_parent_id uuid;

create table if not exists public.barn_watch_camera_pauses (
  stable_id uuid not null,
  camera_id text not null,
  paused_until timestamptz not null,
  paused_by uuid,
  paused_at timestamptz not null default now(),
  primary key (stable_id, camera_id)
);

create table if not exists public.barn_watch_quiet_windows (
  stable_id uuid not null,
  camera_id text not null,
  event_type text not null,
  quiet_until timestamptz not null,
  tap_count integer not null default 1,
  last_tap_at timestamptz not null,
  primary key (stable_id, camera_id, event_type)
);

create table if not exists public.barn_watch_rollup_windows (
  stable_id uuid not null,
  camera_id text not null,
  event_type text not null,
  parent_event_id uuid,
  rollup_count integer not null default 1,
  rollup_since timestamptz not null,
  last_banner_at timestamptz not null,
  primary key (stable_id, camera_id, event_type)
);

create table if not exists public.barn_watch_alert_actions (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid not null,
  camera_id text,
  event_id uuid,
  actor_user_id uuid,
  action text not null,
  detail jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists barn_watch_alert_actions_barn_created
  on public.barn_watch_alert_actions (stable_id, created_at desc);

alter table public.barn_watch_camera_pauses enable row level security;
alter table public.barn_watch_quiet_windows enable row level security;
alter table public.barn_watch_rollup_windows enable row level security;
alter table public.barn_watch_alert_actions enable row level security;
revoke all on public.barn_watch_camera_pauses from public, anon, authenticated;
revoke all on public.barn_watch_quiet_windows from public, anon, authenticated;
revoke all on public.barn_watch_rollup_windows from public, anon, authenticated;
revoke all on public.barn_watch_alert_actions from public, anon, authenticated;
grant select, insert, update, delete on public.barn_watch_camera_pauses to service_role;
grant select, insert, update, delete on public.barn_watch_quiet_windows to service_role;
grant select, insert, update, delete on public.barn_watch_rollup_windows to service_role;
grant select, insert, update, delete on public.barn_watch_alert_actions to service_role;
grant select, insert, update, delete on public.barn_watch_device_events to service_role;

notify pgrst, 'reload schema';

commit;
