-- Prepaid credits and the Analyze Hip price test. Additive. Not applied by deploy.
-- Safe to re-run.

begin;

create table if not exists public.stayblz_credit_wallets (
  user_id uuid primary key,
  balance_cents integer not null default 0 check (balance_cents >= 0),
  updated_at timestamptz not null default now()
);

create table if not exists public.hip_ai_price_arms (
  user_id uuid primary key,
  arm text not null check (char_length(arm) between 2 and 20),
  price_cents integer not null check (price_cents > 0),
  assigned_at timestamptz not null default now()
);

create table if not exists public.hip_ai_free_uses (
  free_key text primary key check (char_length(free_key) between 3 and 80),
  used_count integer not null default 0 check (used_count >= 0),
  updated_at timestamptz not null default now()
);

create table if not exists public.hip_ai_sale_passes (
  user_id uuid not null,
  sale_id text not null check (char_length(sale_id) between 1 and 80),
  created_at timestamptz not null default now(),
  primary key (user_id, sale_id)
);

create table if not exists public.hip_ai_entitlements (
  user_id uuid not null,
  hip_id text not null check (char_length(hip_id) between 1 and 80),
  kind text not null check (kind in ('free', 'paid')),
  created_at timestamptz not null default now(),
  primary key (user_id, hip_id)
);

create table if not exists public.hip_ai_credit_holds (
  id uuid primary key,
  user_id uuid not null,
  hip_id text not null,
  amount_cents integer not null check (amount_cents > 0),
  status text not null check (status in ('held', 'captured', 'refunded')),
  created_at timestamptz not null default now()
);

create table if not exists public.hip_ai_paywall_events (
  id bigint generated always as identity primary key,
  user_id uuid not null,
  arm text not null,
  event text not null check (event in ('hip_ai_paywall_shown', 'purchase_started', 'purchased', 'free_used', 'sale_pass_purchased')),
  hip_id text,
  price_cents integer not null,
  created_at timestamptz not null default now()
);

alter table public.stayblz_credit_wallets enable row level security;
alter table public.hip_ai_price_arms enable row level security;
alter table public.hip_ai_free_uses enable row level security;
alter table public.hip_ai_entitlements enable row level security;
alter table public.hip_ai_credit_holds enable row level security;
alter table public.hip_ai_sale_passes enable row level security;
alter table public.hip_ai_paywall_events enable row level security;

revoke all on public.stayblz_credit_wallets, public.hip_ai_price_arms, public.hip_ai_free_uses, public.hip_ai_sale_passes, public.hip_ai_entitlements, public.hip_ai_credit_holds, public.hip_ai_paywall_events from public, anon, authenticated;
grant select, insert, update, delete on public.stayblz_credit_wallets, public.hip_ai_price_arms, public.hip_ai_free_uses, public.hip_ai_sale_passes, public.hip_ai_entitlements, public.hip_ai_credit_holds, public.hip_ai_paywall_events to service_role;

notify pgrst, 'reload schema';
commit;
