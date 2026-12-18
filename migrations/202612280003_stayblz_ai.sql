-- NOT applied to production. Apply after 202612280002_claim_game.sql. Safe to re-run.
--
-- Stayblz AI: a Stayblz subscription with a monthly base price, included runs, and a
-- Stayblz overage price. Consent rows are the permanent record of the Stayblz price
-- the person approved. Usage rows meter successful Stayblz AI runs only.
-- Nothing here charges a card, creates an invoice, or messages a barn's clients.

begin;

create table if not exists public.stayblz_ai_consents (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  price_cents integer not null check (price_cents between 0 and 100000000),
  included_credits integer not null check (included_credits between 0 and 1000000),
  overage_cents integer not null check (overage_cents between 0 and 100000000),
  consent_text text not null check (char_length(btrim(consent_text)) between 1 and 2000),
  ip_hash text check (ip_hash is null or ip_hash ~ '^[a-f0-9]{64}$'),
  user_agent text check (user_agent is null or char_length(user_agent) <= 300),
  created_at timestamptz not null default now()
);

create index if not exists stayblz_ai_consents_user
  on public.stayblz_ai_consents (user_id, created_at desc);

create table if not exists public.stayblz_ai_usage_logs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  feature text not null check (feature in (
    'barn_copilot', 'sale_hip_analyze', 'stallion_match', 'race_briefing', 'invoice_draft', 'listing_writer'
  )),
  credits_used integer not null check (credits_used between 1 and 100),
  overage_cents integer not null default 0 check (overage_cents between 0 and 100000000),
  input_tokens integer not null default 0 check (input_tokens between 0 and 2000000),
  output_tokens integer not null default 0 check (output_tokens between 0 and 2000000),
  model text not null check (char_length(btrim(model)) between 1 and 80),
  status text not null check (status in ('succeeded')),
  created_at timestamptz not null default now()
);

create index if not exists stayblz_ai_usage_user_created
  on public.stayblz_ai_usage_logs (user_id, created_at desc);
create index if not exists stayblz_ai_usage_feature_created
  on public.stayblz_ai_usage_logs (feature, created_at desc);

alter table public.stayblz_ai_consents enable row level security;
alter table public.stayblz_ai_usage_logs enable row level security;

revoke all on public.stayblz_ai_consents, public.stayblz_ai_usage_logs from public, anon, authenticated;
grant select, insert, update, delete on public.stayblz_ai_consents, public.stayblz_ai_usage_logs to service_role;

notify pgrst, 'reload schema';
commit;
