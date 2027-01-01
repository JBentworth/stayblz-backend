-- Barn Watch barn timezone, work schedule, alert feedback, event snapshots, and
-- learned restless tuning. Additive. Deploy does not apply this file.
-- Until it is applied, the API keeps this state in process memory.

begin;

create table if not exists public.barn_watch_barn_settings (
  stable_id uuid primary key,
  timezone text,
  schedule jsonb not null default '{"windows":[]}'::jsonb,
  timezone_set_at timestamptz,
  schedule_updated_at timestamptz,
  updated_at timestamptz not null default now()
);

create table if not exists public.barn_watch_event_feedback (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null,
  stable_id uuid not null,
  camera_id text not null,
  event_type text not null,
  event_at timestamptz not null,
  label text not null check (label in ('real', 'false_alarm', 'missed')),
  reason text,
  note text,
  user_id uuid not null,
  role text not null,
  applied boolean not null default false,
  created_at timestamptz not null default now()
);

create index if not exists barn_watch_event_feedback_camera_idx
  on public.barn_watch_event_feedback (stable_id, camera_id, created_at desc);

create table if not exists public.barn_watch_event_snapshots (
  event_id uuid primary key,
  stable_id uuid not null,
  camera_id text not null,
  jpeg bytea not null,
  created_at timestamptz not null default now()
);

create table if not exists public.barn_watch_tuning_resets (
  stable_id uuid not null,
  camera_id text not null,
  reset_at timestamptz not null default now(),
  reset_by uuid,
  primary key (stable_id, camera_id)
);

alter table public.barn_watch_barn_settings enable row level security;
alter table public.barn_watch_event_feedback enable row level security;
alter table public.barn_watch_event_snapshots enable row level security;
alter table public.barn_watch_tuning_resets enable row level security;
revoke all on public.barn_watch_barn_settings from public, anon, authenticated;
revoke all on public.barn_watch_event_feedback from public, anon, authenticated;
revoke all on public.barn_watch_event_snapshots from public, anon, authenticated;
revoke all on public.barn_watch_tuning_resets from public, anon, authenticated;

commit;
