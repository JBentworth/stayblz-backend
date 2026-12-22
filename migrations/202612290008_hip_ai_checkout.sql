-- Saved cards, monthly pass, checkout fulfillment, and value signals for Analyze Hip.
-- Additive. Not applied by deploy. Safe to re-run.

begin;

create table if not exists public.hip_ai_month_passes (
  user_id uuid primary key,
  expires_at timestamptz not null,
  stripe_ref text,
  updated_at timestamptz not null default now()
);

create table if not exists public.hip_ai_payment_methods (
  user_id uuid primary key,
  stripe_customer_id text not null check (char_length(stripe_customer_id) between 4 and 80),
  payment_method_id text check (payment_method_id is null or char_length(payment_method_id) between 4 and 80),
  brand text check (brand is null or char_length(brand) between 1 and 40),
  last4 text check (last4 is null or last4 ~ '^[0-9]{4}$'),
  wallet text check (wallet is null or wallet in ('apple_pay', 'google_pay', 'card')),
  saved_where text check (saved_where is null or saved_where in ('after_third', 'near_end', 'wall', 'settings')),
  saved_at timestamptz,
  updated_at timestamptz not null default now()
);

create table if not exists public.hip_ai_card_prompts (
  user_id uuid primary key,
  shown_after_third boolean not null default false,
  shown_near_end boolean not null default false,
  updated_at timestamptz not null default now()
);

create table if not exists public.hip_ai_checkouts (
  stripe_ref text primary key check (char_length(stripe_ref) between 4 and 80),
  user_id uuid not null,
  kind text not null check (kind in ('pack', 'month_pass', 'setup')),
  amount_cents integer not null default 0 check (amount_cents >= 0),
  status text not null check (status in ('open', 'fulfilled', 'failed')),
  created_at timestamptz not null default now()
);

create table if not exists public.hip_ai_value_signals (
  user_id uuid primary key,
  free_used integer not null default 0 check (free_used >= 0),
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  reached_limit_at timestamptz,
  shares integer not null default 0 check (shares >= 0),
  saves integer not null default 0 check (saves >= 0),
  hit_free_limit boolean not null default false
);

create table if not exists public.hip_ai_value_days (
  user_id uuid not null,
  day date not null,
  primary key (user_id, day)
);

create table if not exists public.hip_ai_value_hips (
  user_id uuid not null,
  hip_id text not null check (char_length(hip_id) between 1 and 80),
  primary key (user_id, hip_id)
);

alter table public.billing_settings add column if not exists hip_ai_free_lookups integer
  check (hip_ai_free_lookups is null or (hip_ai_free_lookups >= 0 and hip_ai_free_lookups <= 100));
alter table public.billing_settings add column if not exists hip_ai_price_cents integer
  check (hip_ai_price_cents is null or (hip_ai_price_cents > 0 and hip_ai_price_cents < 100));
alter table public.billing_settings add column if not exists hip_ai_pack_cents integer
  check (hip_ai_pack_cents is null or hip_ai_pack_cents > 0);
alter table public.billing_settings add column if not exists hip_ai_month_pass_cents integer
  check (hip_ai_month_pass_cents is null or hip_ai_month_pass_cents > 0);

create table if not exists public.hip_ai_free_promises (
  user_id uuid primary key,
  free_lookups integer not null check (free_lookups >= 0 and free_lookups <= 100),
  promised_at timestamptz not null default now()
);

alter table public.hip_ai_value_signals add column if not exists hooked_at_free integer;
alter table public.hip_ai_value_signals add column if not exists second_session_at_free integer;
alter table public.hip_ai_value_signals add column if not exists session_count integer not null default 1;
alter table public.hip_ai_value_signals add column if not exists last_session_at timestamptz;
alter table public.hip_ai_value_signals add column if not exists returned_later_day boolean not null default false;

alter table public.hip_ai_paywall_events drop constraint if exists hip_ai_paywall_events_event_check;
alter table public.hip_ai_paywall_events add constraint hip_ai_paywall_events_event_check
  check (event in (
    'hip_ai_paywall_shown', 'purchase_started', 'purchased', 'free_used', 'sale_pass_purchased',
    'month_pass_purchased', 'card_saved', 'card_prompt_shown', 'card_prompt_dismissed'
  ));

alter table public.hip_ai_month_passes enable row level security;
alter table public.hip_ai_payment_methods enable row level security;
alter table public.hip_ai_card_prompts enable row level security;
alter table public.hip_ai_checkouts enable row level security;
alter table public.hip_ai_value_signals enable row level security;
alter table public.hip_ai_value_days enable row level security;
alter table public.hip_ai_value_hips enable row level security;
alter table public.hip_ai_free_promises enable row level security;

revoke all on public.hip_ai_month_passes, public.hip_ai_payment_methods, public.hip_ai_card_prompts, public.hip_ai_checkouts, public.hip_ai_value_signals, public.hip_ai_value_days, public.hip_ai_value_hips, public.hip_ai_free_promises from public, anon, authenticated;
grant select, insert, update, delete on public.hip_ai_month_passes, public.hip_ai_payment_methods, public.hip_ai_card_prompts, public.hip_ai_checkouts, public.hip_ai_value_signals, public.hip_ai_value_days, public.hip_ai_value_hips, public.hip_ai_free_promises to service_role;

notify pgrst, 'reload schema';
commit;
