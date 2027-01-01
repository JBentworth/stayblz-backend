-- Barn Watch per-camera mare assignment. Links to the existing foaling list
-- (repro_pregnancies / repro_foaling_records). Additive. Not applied by deploy.
-- Until this file is applied, assignments stay in process memory.

begin;

create table if not exists public.barn_watch_camera_mares (
  stable_id uuid not null,
  camera_id text not null,
  member_horse_id uuid,
  pregnancy_id uuid,
  mare_name text not null default '' check (char_length(mare_name) <= 120),
  stallion_name text not null default '' check (char_length(stallion_name) <= 120),
  cover_date date,
  due_date date,
  post_foaling_until timestamptz,
  signs jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  primary key (stable_id, camera_id)
);

create index if not exists barn_watch_camera_mares_pregnancy
  on public.barn_watch_camera_mares (pregnancy_id)
  where pregnancy_id is not null;

alter table public.barn_watch_camera_mares enable row level security;
revoke all on public.barn_watch_camera_mares from public, anon, authenticated;

commit;
