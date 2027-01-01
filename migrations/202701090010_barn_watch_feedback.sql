-- Barn Watch alert feedback, per-camera training reset, and event snapshot copies.
-- Additive. Not applied by deploy. Runtime keeps this state in memory until this file is applied.

begin;

create table if not exists public.barn_watch_event_feedback (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null,
  stable_id uuid not null,
  camera_id text not null,
  event_type text not null,
  event_at timestamptz not null,
  label text not null check (label in ('real', 'false_alarm', 'missed')),
  reason text check (
    reason is null
    or reason in ('chores', 'person', 'animal', 'lighting', 'other')
  ),
  note text,
  user_id uuid not null,
  created_at timestamptz not null default now()
);

create index if not exists barn_watch_event_feedback_camera_idx
  on public.barn_watch_event_feedback (stable_id, camera_id, created_at desc);

create index if not exists barn_watch_event_feedback_event_idx
  on public.barn_watch_event_feedback (event_id, created_at desc);

create table if not exists public.barn_watch_camera_training (
  stable_id uuid not null,
  camera_id text not null,
  reset_at timestamptz,
  reset_by uuid,
  updated_at timestamptz not null default now(),
  primary key (stable_id, camera_id)
);

create table if not exists public.barn_watch_event_snapshots (
  event_id uuid primary key,
  stable_id uuid not null,
  camera_id text not null,
  jpeg_base64 text not null,
  created_at timestamptz not null default now()
);

alter table public.barn_watch_event_feedback enable row level security;
alter table public.barn_watch_camera_training enable row level security;
alter table public.barn_watch_event_snapshots enable row level security;
revoke all on public.barn_watch_event_feedback from public, anon, authenticated;
revoke all on public.barn_watch_camera_training from public, anon, authenticated;
revoke all on public.barn_watch_event_snapshots from public, anon, authenticated;

commit;
