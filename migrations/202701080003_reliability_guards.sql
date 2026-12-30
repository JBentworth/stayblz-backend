-- Reliability guards: pipeline run log and once-per-day admin alerts.
-- Additive. Not applied by deploy. Pair: 202701080003_reliability_guards.down.sql
-- FEATURE_RELIABILITY_GUARDS stays off unless the server value is exactly "on".

begin;

create table if not exists public.pipeline_runs (
  id uuid primary key default gen_random_uuid(),
  pipeline text not null check (pipeline ~ '^[a-z][a-z0-9_]{1,39}$'),
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  status text not null default 'running' check (status in ('running', 'ok', 'partial', 'failed', 'skipped')),
  counts jsonb not null default '{}'::jsonb check (jsonb_typeof(counts) = 'object' and octet_length(counts::text) <= 4000),
  error_reason text not null default '' check (char_length(error_reason) <= 400)
);
create index if not exists pipeline_runs_pipeline_started_idx
  on public.pipeline_runs (pipeline, started_at desc);

create table if not exists public.reliability_alert_sends (
  issue_key text not null check (char_length(issue_key) between 1 and 120),
  alert_on date not null,
  created_at timestamptz not null default now(),
  primary key (issue_key, alert_on)
);

alter table public.pipeline_runs enable row level security;
alter table public.reliability_alert_sends enable row level security;
revoke all on public.pipeline_runs from public, anon, authenticated;
revoke all on public.reliability_alert_sends from public, anon, authenticated;
grant select, insert, update, delete on public.pipeline_runs to service_role;
grant select, insert, update, delete on public.reliability_alert_sends to service_role;

insert into public.notification_kinds (kind, category, legacy)
values ('reliability', 'admin', false)
on conflict (kind) do update set category = excluded.category, legacy = excluded.legacy;

notify pgrst, 'reload schema';
commit;
