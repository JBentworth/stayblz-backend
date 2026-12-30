-- Stayblz platform plans, monthly usage, and legacy consent prompts.
-- Additive. Not applied by deploy. Safe to re-run.
-- Apply by hand with Actions → "Apply platform plans migration".
-- Open PRs already use 202701080001 through 202701080005.

begin;

create table if not exists public.platform_plan_subscriptions (
  account_id uuid primary key,
  plan_key text not null check (plan_key in ('free', 'pro', 'barn', 'association')),
  interval text not null default 'month' check (interval in ('month', 'year')),
  status text not null default 'active' check (status in ('incomplete', 'trialing', 'active', 'past_due', 'canceled', 'unpaid')),
  stripe_customer_id text,
  stripe_subscription_id text,
  stripe_price_id text,
  current_period_end timestamptz,
  cancel_at_period_end boolean not null default false,
  legacy_source text,
  confirmed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists platform_plan_subscriptions_stripe_sub_idx
  on public.platform_plan_subscriptions (stripe_subscription_id)
  where stripe_subscription_id is not null;
create index if not exists platform_plan_subscriptions_status_idx
  on public.platform_plan_subscriptions (status, plan_key);

create table if not exists public.platform_usage_months (
  account_id uuid not null,
  period_start date not null,
  texts integer not null default 0 check (texts >= 0),
  ai integer not null default 0 check (ai >= 0),
  video_minutes integer not null default 0 check (video_minutes >= 0),
  alert_80_texts boolean not null default false,
  alert_80_ai boolean not null default false,
  alert_80_video boolean not null default false,
  alert_100_texts boolean not null default false,
  alert_100_ai boolean not null default false,
  alert_100_video boolean not null default false,
  updated_at timestamptz not null default now(),
  primary key (account_id, period_start)
);

create table if not exists public.platform_usage_events (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null,
  period_start date not null,
  kind text not null check (kind in ('texts', 'ai', 'video')),
  quantity integer not null check (quantity > 0),
  idempotency_key text not null,
  stripe_meter_id text,
  created_at timestamptz not null default now(),
  unique (account_id, idempotency_key)
);
create index if not exists platform_usage_events_period_idx
  on public.platform_usage_events (account_id, period_start, kind);

create table if not exists public.platform_plan_prompts (
  account_id uuid primary key,
  suggested_plan text not null check (suggested_plan in ('pro', 'barn', 'association')),
  source text not null,
  dismissed_at timestamptz,
  confirmed_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists public.platform_stripe_events (
  event_id text primary key,
  event_type text not null,
  status text not null default 'processed',
  created_at timestamptz not null default now()
);

alter table public.platform_plan_subscriptions enable row level security;
alter table public.platform_usage_months enable row level security;
alter table public.platform_usage_events enable row level security;
alter table public.platform_plan_prompts enable row level security;
alter table public.platform_stripe_events enable row level security;
revoke all on public.platform_plan_subscriptions, public.platform_usage_months, public.platform_usage_events, public.platform_plan_prompts, public.platform_stripe_events from public, anon, authenticated;
grant select, insert, update, delete on public.platform_plan_subscriptions, public.platform_usage_months, public.platform_usage_events, public.platform_plan_prompts, public.platform_stripe_events to service_role;

commit;
