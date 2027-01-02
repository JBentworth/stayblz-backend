-- NOT applied to production. Deploy does not apply this file.
-- Additive AI provider spend meter, prepaid balances, and alert dedupe.
-- Independent of stayblz_ai_usage_logs and the pending global_assistant usage-log change.
-- Safe to re-run.

begin;

create table if not exists public.ai_provider_spend_events (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  provider text not null check (provider in ('gemini', 'xai')),
  model text not null check (char_length(btrim(model)) between 1 and 120),
  feature text not null check (char_length(btrim(feature)) between 1 and 80),
  user_id uuid,
  workspace_id uuid,
  input_tokens integer not null default 0 check (input_tokens between 0 and 100000000),
  output_tokens integer not null default 0 check (output_tokens between 0 and 100000000),
  grounding_calls integer not null default 0 check (grounding_calls between 0 and 100000),
  search_calls integer not null default 0 check (search_calls between 0 and 100000),
  tts_characters integer not null default 0 check (tts_characters between 0 and 2000000),
  tts_seconds numeric(12, 3) not null default 0 check (tts_seconds >= 0 and tts_seconds <= 86400),
  estimated_usd numeric(14, 8) not null default 0 check (estimated_usd >= 0),
  http_status integer check (http_status is null or (http_status between 0 and 599)),
  ok boolean not null default true,
  price_known boolean not null default true
);

create index if not exists ai_provider_spend_events_created
  on public.ai_provider_spend_events (created_at desc);
create index if not exists ai_provider_spend_events_provider_created
  on public.ai_provider_spend_events (provider, created_at desc);
create index if not exists ai_provider_spend_events_feature_created
  on public.ai_provider_spend_events (feature, created_at desc);
create index if not exists ai_provider_spend_events_user_created
  on public.ai_provider_spend_events (user_id, created_at desc);
create index if not exists ai_provider_spend_events_workspace_created
  on public.ai_provider_spend_events (workspace_id, created_at desc);

create table if not exists public.ai_provider_prepaid_balances (
  provider text primary key check (provider in ('gemini', 'xai')),
  balance_usd numeric(14, 4) not null check (balance_usd >= 0 and balance_usd <= 10000000),
  set_at timestamptz not null default now(),
  set_by uuid,
  note text check (note is null or char_length(note) <= 300)
);

create table if not exists public.ai_provider_spend_alerts (
  provider text not null check (provider in ('gemini', 'xai')),
  threshold_key text not null check (char_length(btrim(threshold_key)) between 1 and 40),
  last_sent_at timestamptz not null default now(),
  last_remaining_usd numeric(14, 4),
  primary key (provider, threshold_key)
);

-- Markup multipliers for the admin margin view. 1.0 means sell at provider cost.
create table if not exists public.ai_spend_markups (
  scope text not null check (scope in ('default', 'feature', 'pack', 'plan')),
  key text not null check (char_length(btrim(key)) between 1 and 80),
  multiplier numeric(8, 4) not null check (multiplier >= 0 and multiplier <= 100),
  updated_at timestamptz not null default now(),
  updated_by uuid,
  primary key (scope, key)
);

alter table public.ai_provider_spend_events enable row level security;
alter table public.ai_provider_prepaid_balances enable row level security;
alter table public.ai_provider_spend_alerts enable row level security;
alter table public.ai_spend_markups enable row level security;

revoke all on public.ai_provider_spend_events, public.ai_provider_prepaid_balances, public.ai_provider_spend_alerts, public.ai_spend_markups
  from public, anon, authenticated;
grant select, insert, update, delete on public.ai_provider_spend_events, public.ai_provider_prepaid_balances, public.ai_provider_spend_alerts, public.ai_spend_markups
  to service_role;

notify pgrst, 'reload schema';
commit;
