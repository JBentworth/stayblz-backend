-- NOT applied to production. Apply after 202612280002_claim_game.sql. Safe to re-run.
--
-- Personalized Claim Game scout rules for the weekly Top 20 Value Picks.
-- The API reads and writes this table only when it exists; a missing table falls
-- back to defaults and still answers.

begin;

create table if not exists public.claim_game_scout_rules (
  user_id uuid primary key references auth.users(id) on delete cascade,
  rules_json jsonb not null default '{}'::jsonb check (jsonb_typeof(rules_json) = 'object'),
  updated_at timestamptz not null default now()
);

alter table public.claim_game_scout_rules enable row level security;

revoke all on public.claim_game_scout_rules from public, anon, authenticated;
grant select, insert, update, delete on public.claim_game_scout_rules to service_role;

notify pgrst, 'reload schema';
commit;
