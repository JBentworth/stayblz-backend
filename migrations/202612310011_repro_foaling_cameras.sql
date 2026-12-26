-- Stayblz AI Foaling Camera Watch. Apply after 202612310001_reproduction.sql.
-- 202612310005 is already used by remaining route indexes, and 202612310010 is
-- reserved by the in-flight Foaling Watch check-in migration, so this file is 0011.
-- Deploy does not apply this file. Safe to re-run. RLS on, no browser grants,
-- service role only (respects 202611090002_rls_guard.sql).
begin;

create table if not exists public.repro_foaling_cameras (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid not null references public.member_stables(id) on delete cascade,
  mare_id uuid references public.repro_mares(id) on delete set null,
  name text not null check (char_length(btrim(name)) between 1 and 120),
  stall_label text check (stall_label is null or char_length(stall_label) <= 80),
  brand text not null default 'generic_rtsp'
    check (brand in (
      'reolink', 'ubiquiti_unifi', 'wyze', 'tapo', 'amcrest', 'hikvision_dahua',
      'axis', 'generic_rtsp', 'hls', 'mjpeg_snapshot', 'spare_phone'
    )),
  stream_protocol text not null default 'rtsp'
    check (stream_protocol in ('rtsp', 'hls', 'mjpeg', 'http_snapshot', 'webrtc', 'device_upload')),
  stream_url text check (stream_url is null or char_length(stream_url) <= 2000),
  snapshot_url text check (snapshot_url is null or char_length(snapshot_url) <= 2000),
  night_watch_enabled boolean not null default true,
  watch_mode text not null default 'overnight'
    check (watch_mode in ('overnight', 'always_24_7', 'manual')),
  watch_start_hour smallint not null default 20 check (watch_start_hour between 0 and 23),
  watch_end_hour smallint not null default 6 check (watch_end_hour between 0 and 23),
  timezone text not null default 'America/Denver' check (char_length(timezone) between 1 and 80),
  poll_interval_seconds integer not null default 45 check (poll_interval_seconds between 15 and 600),
  alert_sensitivity text not null default 'high'
    check (alert_sensitivity in ('standard', 'high', 'maximum')),
  alert_all_team boolean not null default true,
  status text not null default 'idle'
    check (status in ('idle', 'watching', 'alerting', 'offline', 'error')),
  consecutive_failures integer not null default 0 check (consecutive_failures >= 0),
  consecutive_obstructed integer not null default 0 check (consecutive_obstructed >= 0),
  consecutive_ai_failures integer not null default 0 check (consecutive_ai_failures >= 0),
  consecutive_lying_minutes integer not null default 0 check (consecutive_lying_minutes >= 0),
  last_frame_url text,
  last_frame_path text,
  last_frame_at timestamptz,
  last_ai_state text,
  last_ai_confidence numeric(4,3),
  last_ai_summary text,
  last_alert_sent_at timestamptz,
  last_alert_severity text,
  last_error text,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists repro_foaling_cameras_stable
  on public.repro_foaling_cameras (stable_id, created_at desc);
create index if not exists repro_foaling_cameras_mare
  on public.repro_foaling_cameras (mare_id)
  where mare_id is not null;
create index if not exists repro_foaling_cameras_watch
  on public.repro_foaling_cameras (night_watch_enabled, watch_mode, status);

create table if not exists public.repro_camera_ai_events (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid not null references public.member_stables(id) on delete cascade,
  camera_id uuid not null references public.repro_foaling_cameras(id) on delete cascade,
  mare_id uuid references public.repro_mares(id) on delete set null,
  event_type text not null
    check (event_type in (
      'routine_check', 'restlessness', 'prolonged_lying', 'early_labor',
      'active_foaling', 'foal_born', 'camera_offline', 'camera_obstructed',
      'ai_unavailable', 'test_alert'
    )),
  severity text not null default 'info'
    check (severity in ('info', 'watch', 'urgent', 'critical')),
  ai_state text not null
    check (ai_state in (
      'calm_standing', 'calm_lying', 'restless', 'early_labor', 'active_foaling',
      'foal_born', 'obstructed_or_dark', 'empty_stall', 'offline'
    )),
  confidence numeric(4,3),
  summary text not null check (char_length(summary) between 1 and 800),
  indicators jsonb not null default '[]'::jsonb,
  frame_url text,
  alert_dispatched boolean not null default false,
  alert_recipients_notified integer not null default 0,
  alert_channels jsonb not null default '{}'::jsonb,
  acknowledged_by uuid references auth.users(id) on delete set null,
  acknowledged_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists repro_camera_ai_events_stable
  on public.repro_camera_ai_events (stable_id, created_at desc);
create index if not exists repro_camera_ai_events_camera
  on public.repro_camera_ai_events (camera_id, created_at desc);
create index if not exists repro_camera_ai_events_mare
  on public.repro_camera_ai_events (mare_id)
  where mare_id is not null;
create index if not exists repro_camera_ai_events_open
  on public.repro_camera_ai_events (stable_id, acknowledged_at, created_at desc);

do $$ declare t text; begin
  foreach t in array array['repro_foaling_cameras', 'repro_camera_ai_events'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
  end loop;
end $$;

notify pgrst, 'reload schema';
commit;
