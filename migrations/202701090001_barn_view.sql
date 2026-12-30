-- Stayblz Barn View V1: multi-purpose AI horse and barn camera monitoring.
-- Apply after 202612310001_reproduction.sql when foaling-mare links are used.
-- 202612310011 is already used by repro_client_foaling_shares, and several open
-- PRs already use 202701010006, so this file is 202701090001, after main's 202701080001.
-- Deploy does not apply this file. Safe to re-run. Additive only.
-- RLS on, no browser grants, service role only (respects 202611090002_rls_guard.sql).
begin;

create table if not exists public.barn_bridges (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid not null references public.member_stables(id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 1 and 120),
  pairing_code text not null unique check (pairing_code ~ '^[A-Z0-9]{8}$'),
  bridge_token_hash text unique,
  status text not null default 'pending'
    check (status in ('pending', 'paired', 'online', 'offline', 'revoked')),
  last_seen_at timestamptz,
  version text check (version is null or char_length(version) <= 40),
  discovered_cameras_json jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists barn_bridges_stable
  on public.barn_bridges (stable_id, created_at desc);
create index if not exists barn_bridges_pairing
  on public.barn_bridges (pairing_code)
  where status = 'pending';

create table if not exists public.barn_cameras (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid not null references public.member_stables(id) on delete cascade,
  bridge_id uuid references public.barn_bridges(id) on delete set null,
  name text not null check (char_length(btrim(name)) between 1 and 120),
  location_type text not null default 'stall'
    check (location_type in ('stall', 'aisle', 'paddock', 'walker', 'arena', 'track', 'other')),
  stall_label text check (stall_label is null or char_length(stall_label) <= 80),
  brand text check (brand is null or char_length(brand) <= 80),
  model text check (model is null or char_length(model) <= 80),
  connection_type text not null default 'snapshot_upload'
    check (connection_type in ('barn_bridge_rtsp', 'spare_phone', 'snapshot_upload', 'rtmp_push')),
  stream_key text not null unique check (char_length(stream_key) between 16 and 80),
  upload_token_hash text unique,
  rtsp_path_encrypted text,
  watch_mode text not null default 'off'
    check (watch_mode in ('foaling', 'sick_colic', 'stall_safety', 'training', 'custom', 'off')),
  custom_watch_prompt text check (custom_watch_prompt is null or char_length(custom_watch_prompt) <= 2000),
  ai_enabled boolean not null default true,
  sample_interval_sec integer not null default 45 check (sample_interval_sec between 15 and 600),
  watch_schedule_json jsonb not null default '{}'::jsonb,
  status text not null default 'idle'
    check (status in ('idle', 'watching', 'alerting', 'offline', 'error')),
  last_frame_url text,
  last_frame_path text,
  last_frame_at timestamptz,
  last_error text,
  last_ai_state text,
  last_ai_confidence numeric(4,3),
  last_ai_summary text,
  last_alert_sent_at timestamptz,
  last_alert_severity text,
  consecutive_failures integer not null default 0 check (consecutive_failures >= 0),
  consecutive_ai_failures integer not null default 0 check (consecutive_ai_failures >= 0),
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists barn_cameras_stable
  on public.barn_cameras (stable_id, created_at desc);
create index if not exists barn_cameras_bridge
  on public.barn_cameras (bridge_id)
  where bridge_id is not null;
create index if not exists barn_cameras_watch
  on public.barn_cameras (ai_enabled, watch_mode, status);
create index if not exists barn_cameras_stream_key
  on public.barn_cameras (stream_key);

-- horse_id is a My Horses owner_horses.id, or a barn member_horses.id when that
-- inventory row is not yet linked to My Horses. No single FK, so both kinds work.
create table if not exists public.barn_camera_horses (
  camera_id uuid not null references public.barn_cameras(id) on delete cascade,
  horse_id uuid not null,
  repro_mare_id uuid references public.repro_mares(id) on delete set null,
  is_primary boolean not null default false,
  created_at timestamptz not null default now(),
  primary key (camera_id, horse_id)
);

create index if not exists barn_camera_horses_horse
  on public.barn_camera_horses (horse_id);
create index if not exists barn_camera_horses_mare
  on public.barn_camera_horses (repro_mare_id)
  where repro_mare_id is not null;
create unique index if not exists barn_camera_horses_one_primary
  on public.barn_camera_horses (camera_id)
  where is_primary;

create table if not exists public.camera_ai_events (
  id uuid primary key default gen_random_uuid(),
  camera_id uuid not null references public.barn_cameras(id) on delete cascade,
  stable_id uuid not null references public.member_stables(id) on delete cascade,
  watch_mode text not null
    check (watch_mode in ('foaling', 'sick_colic', 'stall_safety', 'training', 'custom', 'off')),
  severity text not null default 'info'
    check (severity in ('info', 'warning', 'critical')),
  summary text not null check (char_length(summary) between 1 and 800),
  detected_signs_json jsonb not null default '[]'::jsonb,
  snapshot_url text,
  acknowledged_by uuid references auth.users(id) on delete set null,
  acknowledged_at timestamptz,
  escalated_count integer not null default 0 check (escalated_count >= 0),
  created_at timestamptz not null default now()
);

create index if not exists camera_ai_events_stable
  on public.camera_ai_events (stable_id, created_at desc);
create index if not exists camera_ai_events_camera
  on public.camera_ai_events (camera_id, created_at desc);
create index if not exists camera_ai_events_open
  on public.camera_ai_events (stable_id, acknowledged_at, created_at desc);
create index if not exists camera_ai_events_open_critical
  on public.camera_ai_events (camera_id, created_at desc)
  where severity = 'critical' and acknowledged_at is null;

create table if not exists public.camera_access_grants (
  id uuid primary key default gen_random_uuid(),
  camera_id uuid not null references public.barn_cameras(id) on delete cascade,
  stable_id uuid not null references public.member_stables(id) on delete cascade,
  grantee_user_id uuid not null references auth.users(id) on delete cascade,
  grantee_role text not null
    check (grantee_role in ('owner', 'co_owner', 'trainer', 'vet', 'foaling_manager', 'staff')),
  can_view_live boolean not null default true,
  can_manage boolean not null default false,
  can_receive_alerts boolean not null default true,
  granted_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  unique (camera_id, grantee_user_id)
);

create index if not exists camera_access_grants_user
  on public.camera_access_grants (grantee_user_id, camera_id);
create index if not exists camera_access_grants_stable
  on public.camera_access_grants (stable_id, camera_id);

do $$ declare t text; begin
  foreach t in array array[
    'barn_bridges',
    'barn_cameras',
    'barn_camera_horses',
    'camera_ai_events',
    'camera_access_grants'
  ] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
  end loop;
end $$;

notify pgrst, 'reload schema';
commit;
