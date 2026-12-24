-- Supreme Q Racing Challenge, Stage 1.
-- Additive. Deploy does not apply this file. Safe to re-run.
-- Spec table names map onto challenge_* so they do not collide with the
-- existing nominations calendar (horse_nominations) or stallion directory.
-- Users are public.accounts; horses are public.owner_horses.
-- Business rules (fees, splits, slot cap, points, payout weights) live in
-- challenge_config, not in application constants.

begin;

create table if not exists public.challenge_config (
  id integer primary key default 1 check (id = 1),
  max_stallion_slots integer not null default 60 check (max_stallion_slots between 1 and 500),
  stallion_annual_fee numeric(10,2) not null default 5000.00 check (stallion_annual_fee >= 0),
  weanling_fee numeric(10,2) not null default 700.00 check (weanling_fee >= 0),
  yearling_fee numeric(10,2) not null default 700.00 check (yearling_fee >= 0),
  two_yo_entry_fee numeric(10,2) not null default 1000.00 check (two_yo_entry_fee >= 0),
  quarterly_sustaining_fee numeric(10,2) not null default 500.00 check (quarterly_sustaining_fee >= 0),
  purse_pool_split numeric(5,2) not null default 70.00 check (purse_pool_split >= 0 and purse_pool_split <= 100),
  admin_reserve_split numeric(5,2) not null default 30.00 check (admin_reserve_split >= 0 and admin_reserve_split <= 100),
  owner_payout_pct numeric(5,2) not null default 80.00 check (owner_payout_pct >= 0),
  breeder_payout_pct numeric(5,2) not null default 10.00 check (breeder_payout_pct >= 0),
  stallion_payout_pct numeric(5,2) not null default 10.00 check (stallion_payout_pct >= 0),
  trainer_payout_pct numeric(5,2) not null default 0.00 check (trainer_payout_pct >= 0),
  jockey_payout_pct numeric(5,2) not null default 0.00 check (jockey_payout_pct >= 0),
  active_quarter text not null default '2027-Q1' check (active_quarter ~ '^[0-9]{4}-Q[1-4]$'),
  rules jsonb not null default '{
    "baseFinishPoints": {"1": 10, "2": 7, "3": 5, "4": 3, "5": 1},
    "classMultipliers": {"maiden": 1.0, "claiming": 1.0, "allowance": 1.25, "trial": 1.25, "stakes": 1.5, "graded": 1.5},
    "fieldBonusPerHorse": 0.5,
    "fieldBonusCap": 5.0,
    "payoutWeights": [35, 18, 12, 9, 7, 5.5, 4.5, 3.5, 3, 2.5],
    "divisionPoolPct": {"2YO_CG": 25, "2YO_F": 25, "3YO_OPEN": 25, "OLDER_3PLUS": 25}
  }'::jsonb,
  updated_at timestamptz not null default now(),
  check (purse_pool_split + admin_reserve_split = 100),
  check (owner_payout_pct + breeder_payout_pct + stallion_payout_pct + trainer_payout_pct + jockey_payout_pct = 100),
  check (jsonb_typeof(rules) = 'object')
);

insert into public.challenge_config (id) values (1)
on conflict (id) do nothing;

create table if not exists public.challenge_stallion_slots (
  id uuid primary key default gen_random_uuid(),
  slot_number integer not null unique check (slot_number >= 1),
  stallion_name text not null check (char_length(btrim(stallion_name)) between 1 and 255),
  equibase_sire_id text not null unique check (char_length(btrim(equibase_sire_id)) between 1 and 64),
  owner_user_id uuid references public.accounts(id) on delete set null,
  status text not null default 'active' check (status in ('active', 'grace_period', 'inactive')),
  enrollment_year integer not null check (enrollment_year between 2020 and 2100),
  annual_fee_paid boolean not null default false,
  created_at timestamptz not null default now()
);

create index if not exists challenge_stallion_slots_status
  on public.challenge_stallion_slots (status, slot_number);

create table if not exists public.challenge_nominations (
  id uuid primary key default gen_random_uuid(),
  horse_id uuid not null unique references public.owner_horses(id) on delete cascade,
  sire_slot_id uuid not null references public.challenge_stallion_slots(id) on delete restrict,
  dam_name text not null check (char_length(btrim(dam_name)) between 1 and 255),
  foal_year integer not null check (foal_year between 1990 and 2100),
  registration_number text check (registration_number is null or char_length(registration_number) between 1 and 100),
  age_category text not null check (age_category in ('weanling', 'yearling', '2yo', '3yo', '4yo_plus')),
  status text not null default 'pending_reg' check (status in ('pending_reg', 'eligible', 'lapsed', 'late_buy_in')),
  qtr_sustaining_paid boolean not null default false,
  sustaining_paid_on date,
  active_quarter text check (active_quarter is null or active_quarter ~ '^[0-9]{4}-Q[1-4]$'),
  nomination_fee_paid boolean not null default false,
  updated_at timestamptz not null default now()
);

create index if not exists challenge_nominations_sire
  on public.challenge_nominations (sire_slot_id);
create index if not exists challenge_nominations_status
  on public.challenge_nominations (status, active_quarter);

create table if not exists public.challenge_race_results (
  id uuid primary key default gen_random_uuid(),
  horse_id uuid not null references public.owner_horses(id) on delete cascade,
  quarter_id text not null check (quarter_id ~ '^[0-9]{4}-Q[1-4]$'),
  track_code text not null check (char_length(btrim(track_code)) between 1 and 16),
  track_name text check (track_name is null or char_length(track_name) <= 120),
  race_date date not null,
  race_number integer check (race_number is null or race_number between 1 and 20),
  race_class text check (race_class is null or char_length(race_class) <= 64),
  finish_position integer not null check (finish_position >= 1),
  field_size integer not null default 10 check (field_size >= 1),
  official_earnings numeric(10,2) not null default 0.00 check (official_earnings >= 0),
  speed_index integer,
  points_awarded numeric(8,2) not null,
  chart_pdf_url text,
  is_disqualified boolean not null default false,
  created_at timestamptz not null default now(),
  unique (horse_id, race_date, track_code, race_number)
);

create index if not exists challenge_race_results_quarter
  on public.challenge_race_results (quarter_id, horse_id, race_date);

create table if not exists public.challenge_quarterly_payouts (
  id uuid primary key default gen_random_uuid(),
  quarter_id text not null check (quarter_id ~ '^[0-9]{4}-Q[1-4]$'),
  division text not null check (division in ('2YO_CG', '2YO_F', '3YO_OPEN', 'OLDER_3PLUS')),
  horse_id uuid not null references public.owner_horses(id) on delete cascade,
  rank integer not null check (rank between 1 and 10),
  purse_weight_pct numeric(5,2) not null,
  total_award numeric(12,2) not null default 0,
  owner_share numeric(12,2) not null default 0,
  breeder_share numeric(12,2) not null default 0,
  stallion_share numeric(12,2) not null default 0,
  trainer_share numeric(12,2) not null default 0,
  jockey_share numeric(12,2) not null default 0,
  payout_status text not null default 'provisional' check (payout_status in ('provisional', 'locked', 'disbursed')),
  unique (quarter_id, division, horse_id),
  unique (quarter_id, division, rank)
);

create table if not exists public.challenge_fee_ledger (
  id uuid primary key default gen_random_uuid(),
  quarter_id text not null check (quarter_id ~ '^[0-9]{4}-Q[1-4]$'),
  kind text not null check (kind in ('stallion_annual', 'weanling', 'yearling', 'two_yo_entry', 'quarterly_sustaining', 'late_buy_in')),
  amount numeric(12,2) not null check (amount >= 0),
  stallion_slot_id uuid references public.challenge_stallion_slots(id) on delete set null,
  nomination_id uuid references public.challenge_nominations(id) on delete set null,
  paid_on date not null default current_date,
  created_at timestamptz not null default now()
);

create index if not exists challenge_fee_ledger_quarter
  on public.challenge_fee_ledger (quarter_id);

create table if not exists public.challenge_rank_snapshots (
  quarter_id text not null check (quarter_id ~ '^[0-9]{4}-Q[1-4]$'),
  division text not null check (division in ('2YO_CG', '2YO_F', '3YO_OPEN', 'OLDER_3PLUS')),
  horse_id uuid not null references public.owner_horses(id) on delete cascade,
  previous_rank integer,
  current_rank integer not null,
  updated_at timestamptz not null default now(),
  primary key (quarter_id, division, horse_id)
);

alter table public.challenge_config enable row level security;
alter table public.challenge_stallion_slots enable row level security;
alter table public.challenge_nominations enable row level security;
alter table public.challenge_race_results enable row level security;
alter table public.challenge_quarterly_payouts enable row level security;
alter table public.challenge_fee_ledger enable row level security;
alter table public.challenge_rank_snapshots enable row level security;

revoke all on public.challenge_config, public.challenge_stallion_slots, public.challenge_nominations,
  public.challenge_race_results, public.challenge_quarterly_payouts, public.challenge_fee_ledger,
  public.challenge_rank_snapshots
  from public, anon, authenticated;
grant select, insert, update, delete on public.challenge_config, public.challenge_stallion_slots,
  public.challenge_nominations, public.challenge_race_results, public.challenge_quarterly_payouts,
  public.challenge_fee_ledger, public.challenge_rank_snapshots
  to service_role;

notify pgrst, 'reload schema';
commit;
