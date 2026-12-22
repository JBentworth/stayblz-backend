-- Gemini career-history fallback for horses Sporting Life does not cover.
-- NOT applied by deploy. Safe to re-run. Apply after 202612290010_horse_career_starts.sql.
-- A field the grounded search did not verify stays null. Nothing here is invented.

begin;

alter table public.horse_career_starts
  add column if not exists speed_figure integer
    check (speed_figure is null or (speed_figure >= 0 and speed_figure <= 200)),
  add column if not exists purse_amount integer
    check (purse_amount is null or (purse_amount >= 0 and purse_amount <= 100000000)),
  add column if not exists claiming_price integer
    check (claiming_price is null or (claiming_price >= 0 and claiming_price <= 100000000));

create table if not exists public.horse_career_gemini_state (
  horse_key text primary key check (char_length(horse_key) between 3 and 160),
  horse_name text not null check (char_length(btrim(horse_name)) between 1 and 120),
  last_synced_at timestamptz,
  last_race_date date,
  status text not null check (status in ('pending', 'ok', 'failed', 'not_found')),
  last_error text check (last_error is null or char_length(last_error) <= 300),
  lookup_meta jsonb,
  updated_at timestamptz not null default now()
);

create table if not exists public.horse_career_gemini_lookups (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  stable_id uuid references public.member_stables(id) on delete set null,
  horse_key text not null check (char_length(horse_key) between 3 and 160),
  horse_name text not null check (char_length(btrim(horse_name)) between 1 and 120),
  billed_cents integer not null check (billed_cents between 0 and 1000000),
  input_tokens integer not null default 0 check (input_tokens >= 0),
  output_tokens integer not null default 0 check (output_tokens >= 0),
  grounding_queries integer not null default 0 check (grounding_queries >= 0),
  estimated_usd numeric(12, 6) not null default 0 check (estimated_usd >= 0),
  model text check (model is null or char_length(model) <= 80),
  created_at timestamptz not null default now()
);

create index if not exists horse_career_gemini_lookups_user
  on public.horse_career_gemini_lookups (user_id, created_at desc);

create index if not exists horse_career_gemini_lookups_created
  on public.horse_career_gemini_lookups (created_at desc);

alter table public.horse_career_gemini_state enable row level security;
alter table public.horse_career_gemini_lookups enable row level security;

revoke all on public.horse_career_gemini_state from public, anon, authenticated;
revoke all on public.horse_career_gemini_lookups from public, anon, authenticated;
grant select, insert, update, delete on public.horse_career_gemini_state to service_role;
grant select, insert, update, delete on public.horse_career_gemini_lookups to service_role;

notify pgrst, 'reload schema';
commit;
