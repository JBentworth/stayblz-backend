-- Paper-ticket coaching: simulated tickets, acknowledgments, bankroll, and AI suggestion logs.
-- NOT applied to production. Deploy does not apply this file. Apply only by hand
-- through Actions -> "Apply paper ticket coach migration".
-- Additive only. Safe to re-run. RLS on, no browser grants, service role only.
begin;

create table if not exists public.paper_ticket_acks (
  user_id uuid not null references public.accounts(id) on delete cascade,
  ack_version text not null check (char_length(ack_version) between 1 and 40),
  accepted_at timestamptz not null default now(),
  primary key (user_id, ack_version)
);

create table if not exists public.paper_ticket_bankrolls (
  user_id uuid primary key references public.accounts(id) on delete cascade,
  starting_cents integer not null default 100000 check (starting_cents between 100 and 100000000),
  current_cents integer not null default 100000 check (current_cents between -100000000 and 100000000),
  kelly_fraction numeric(4, 3) not null default 0.250 check (kelly_fraction > 0 and kelly_fraction <= 1),
  updated_at timestamptz not null default now()
);

create table if not exists public.paper_tickets (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.accounts(id) on delete cascade,
  bet_type text not null check (bet_type in ('win', 'place', 'exacta', 'trifecta', 'multi')),
  status text not null default 'open' check (status in ('open', 'hit', 'miss', 'refund', 'void')),
  stake_cents integer not null check (stake_cents between 1 and 10000000),
  payout_cents integer check (payout_cents is null or payout_cents >= 0),
  profit_cents integer,
  roi numeric(10, 4),
  decimal_odds numeric(10, 4),
  track text not null check (char_length(track) between 1 and 80),
  race_date date not null,
  race_number integer not null check (race_number between 1 and 20),
  race_code text not null default 'gallops' check (race_code in ('gallops', 'harness')),
  country text not null default 'us' check (char_length(country) between 2 and 3),
  selections jsonb not null default '[]'::jsonb check (jsonb_typeof(selections) = 'array'),
  legs jsonb not null default '[]'::jsonb check (jsonb_typeof(legs) = 'array'),
  odds_snapshot jsonb not null default '{}'::jsonb check (jsonb_typeof(odds_snapshot) = 'object'),
  probabilities jsonb not null default '{}'::jsonb check (jsonb_typeof(probabilities) = 'object'),
  suggestion_id uuid,
  grade_reason text check (grade_reason is null or char_length(grade_reason) <= 400),
  graded_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists paper_tickets_user_created_idx
  on public.paper_tickets (user_id, created_at desc);
create index if not exists paper_tickets_open_idx
  on public.paper_tickets (race_date, status) where status = 'open';

create table if not exists public.paper_ticket_ai_logs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.accounts(id) on delete cascade,
  ticket_id uuid references public.paper_tickets(id) on delete set null,
  model text not null check (char_length(model) between 1 and 80),
  prompt_version text not null check (char_length(prompt_version) between 1 and 80),
  probabilities jsonb not null default '{}'::jsonb,
  odds_snapshot jsonb not null default '{}'::jsonb,
  math_snapshot jsonb not null default '{}'::jsonb,
  suggested_structure jsonb not null default '{}'::jsonb,
  explanation text check (explanation is null or char_length(explanation) <= 4000),
  graded_status text check (graded_status is null or graded_status in ('hit', 'miss', 'refund', 'void')),
  graded_roi numeric(10, 4),
  calibration numeric(10, 6),
  input_tokens integer not null default 0,
  output_tokens integer not null default 0,
  created_at timestamptz not null default now(),
  graded_at timestamptz
);

create index if not exists paper_ticket_ai_logs_user_created_idx
  on public.paper_ticket_ai_logs (user_id, created_at desc);
create index if not exists paper_ticket_ai_logs_open_idx
  on public.paper_ticket_ai_logs (created_at) where graded_at is null;

alter table public.paper_ticket_acks enable row level security;
alter table public.paper_ticket_bankrolls enable row level security;
alter table public.paper_tickets enable row level security;
alter table public.paper_ticket_ai_logs enable row level security;

revoke all on public.paper_ticket_acks from public, anon, authenticated;
revoke all on public.paper_ticket_bankrolls from public, anon, authenticated;
revoke all on public.paper_tickets from public, anon, authenticated;
revoke all on public.paper_ticket_ai_logs from public, anon, authenticated;

grant select, insert, update, delete on public.paper_ticket_acks to service_role;
grant select, insert, update, delete on public.paper_ticket_bankrolls to service_role;
grant select, insert, update, delete on public.paper_tickets to service_role;
grant select, insert, update, delete on public.paper_ticket_ai_logs to service_role;

notify pgrst, 'reload schema';
commit;
