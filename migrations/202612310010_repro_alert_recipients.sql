-- Foaling alert recipients, daily Stayblz Chat DM summaries, and delivery audit.
-- Apply after 202612310001_reproduction.sql. Deploy does not apply this file.
-- 202612310003 is already used by barn office read indexes, so this file is 202612310010.
-- stable_id references public.member_stables, matching the other repro_* tables.
-- RLS on, no browser grants, service role only (same as 202612310001_reproduction.sql).
-- Safe to re-run. Adds tables and columns; removes no data.
begin;

create table if not exists public.repro_alert_recipients (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid not null references public.member_stables(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null default 'foaling_manager'
    check (char_length(btrim(role)) between 1 and 40),
  push_reminders boolean not null default true,
  daily_dm boolean not null default true,
  dm_sender_id uuid references auth.users(id) on delete set null,
  send_hour_local integer not null default 7
    check (send_hour_local between 0 and 23),
  timezone text not null default 'America/Denver'
    check (char_length(btrim(timezone)) between 1 and 80),
  summary_window_days integer not null default 30
    check (summary_window_days between 1 and 90),
  enabled boolean not null default true,
  last_daily_dm_date date,
  email_backup boolean not null default true,
  sms_backup boolean not null default true,
  backup_email text
    check (backup_email is null or char_length(btrim(backup_email)) between 3 and 254),
  backup_phone text
    check (backup_phone is null or char_length(btrim(backup_phone)) between 8 and 20),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (stable_id, user_id)
);

alter table public.repro_alert_recipients
  add column if not exists email_backup boolean not null default true,
  add column if not exists sms_backup boolean not null default true,
  add column if not exists backup_email text,
  add column if not exists backup_phone text;

create index if not exists repro_alert_recipients_stable
  on public.repro_alert_recipients (stable_id, enabled);

create index if not exists repro_alert_recipients_daily
  on public.repro_alert_recipients (enabled, daily_dm)
  where enabled = true and daily_dm = true;

create table if not exists public.repro_alert_deliveries (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid not null references public.member_stables(id) on delete cascade,
  recipient_id uuid references public.repro_alert_recipients(id) on delete set null,
  user_id uuid references auth.users(id) on delete set null,
  alert_kind text not null
    check (alert_kind in ('reminder', 'daily_summary', 'test')),
  ref_id text not null default ''
    check (char_length(ref_id) <= 160),
  channel text not null
    check (channel in ('push', 'dm', 'email', 'sms')),
  status text not null
    check (status in ('sent', 'skipped', 'failed')),
  error_message text not null default ''
    check (char_length(error_message) <= 300),
  created_at timestamptz not null default now()
);

create index if not exists repro_alert_deliveries_stable
  on public.repro_alert_deliveries (stable_id, created_at desc);

create index if not exists repro_alert_deliveries_recipient
  on public.repro_alert_deliveries (recipient_id, created_at desc);

do $$ declare t text; begin
  foreach t in array array['repro_alert_recipients', 'repro_alert_deliveries'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
  end loop;
end $$;

notify pgrst, 'reload schema';
commit;
