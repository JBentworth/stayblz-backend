-- Barn Watch per-camera monitoring, training feedback, and clip metadata.
-- Additive. Not applied by deploy. Runtime keeps this state in memory until this file is applied.

begin;

create table if not exists public.barn_watch_monitoring (
  stable_id uuid not null,
  camera_id text not null,
  mode text not null check (mode in ('watch', 'foaling', 'security', 'vet_alert')),
  sensitivity text not null check (sensitivity in ('low', 'med', 'high')),
  threshold numeric not null check (threshold >= 0.3 and threshold <= 0.95),
  timezone text not null default 'America/Denver',
  schedule jsonb not null default '"always"'::jsonb,
  zones jsonb not null default '[]'::jsonb,
  recipients jsonb,
  updated_at timestamptz not null default now(),
  primary key (stable_id, camera_id)
);

create table if not exists public.barn_watch_training_clips (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid not null,
  camera_id text not null,
  event_id uuid,
  content_type text not null,
  storage_path text,
  label text check (label is null or label in ('real', 'false_alarm', 'missed')),
  note text,
  created_at timestamptz not null default now()
);

alter table public.barn_watch_monitoring enable row level security;
alter table public.barn_watch_training_clips enable row level security;
revoke all on public.barn_watch_monitoring from public, anon, authenticated;
revoke all on public.barn_watch_training_clips from public, anon, authenticated;

commit;
