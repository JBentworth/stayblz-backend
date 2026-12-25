-- Supreme Q Racing Challenge, Stages 3 and 4.
-- Additive. Deploy does not apply this file. Safe to re-run.
-- Payments stay in Stripe test mode. Live keys are refused in the API.

begin;

alter table public.challenge_stallion_slots
  drop constraint if exists challenge_stallion_slots_status_check;
alter table public.challenge_stallion_slots
  add constraint challenge_stallion_slots_status_check
  check (status in ('pending', 'active', 'grace_period', 'inactive'));

alter table public.challenge_nominations
  add column if not exists equibase_horse_id text
    check (equibase_horse_id is null or char_length(btrim(equibase_horse_id)) between 1 and 64),
  add column if not exists breeder_user_id uuid references public.accounts(id) on delete set null,
  add column if not exists esign_envelope_id text,
  add column if not exists esign_status text not null default 'pending'
    check (esign_status in ('pending', 'signed', 'declined'));

create unique index if not exists challenge_nominations_equibase
  on public.challenge_nominations (equibase_horse_id)
  where equibase_horse_id is not null;

create table if not exists public.challenge_slot_waitlist (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.accounts(id) on delete cascade,
  stallion_name text not null check (char_length(btrim(stallion_name)) between 1 and 255),
  equibase_sire_id text not null check (char_length(btrim(equibase_sire_id)) between 1 and 64),
  status text not null default 'waiting' check (status in ('waiting', 'offered', 'cancelled')),
  created_at timestamptz not null default now()
);

create index if not exists challenge_slot_waitlist_status
  on public.challenge_slot_waitlist (status, created_at);

create table if not exists public.challenge_payments (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.accounts(id) on delete cascade,
  kind text not null check (kind in ('stallion_annual', 'weanling', 'yearling', 'two_yo_entry', 'quarterly_sustaining', 'late_buy_in')),
  amount numeric(12,2) not null check (amount >= 0),
  quarter_id text not null check (quarter_id ~ '^[0-9]{4}-Q[1-4]$'),
  stallion_slot_id uuid references public.challenge_stallion_slots(id) on delete set null,
  nomination_id uuid references public.challenge_nominations(id) on delete set null,
  stripe_checkout_id text,
  stripe_payment_intent_id text,
  stripe_subscription_id text,
  status text not null default 'pending' check (status in ('pending', 'paid', 'failed', 'stub')),
  stub boolean not null default false,
  created_at timestamptz not null default now(),
  paid_at timestamptz
);

create unique index if not exists challenge_payments_checkout
  on public.challenge_payments (stripe_checkout_id)
  where stripe_checkout_id is not null;
create unique index if not exists challenge_payments_intent
  on public.challenge_payments (stripe_payment_intent_id)
  where stripe_payment_intent_id is not null;

create table if not exists public.challenge_stripe_events (
  event_id text primary key check (char_length(event_id) between 3 and 200),
  event_type text not null,
  processed_at timestamptz not null default now()
);

create table if not exists public.challenge_esign_envelopes (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.accounts(id) on delete cascade,
  kind text not null check (kind in ('stallion_slot', 'offspring', 'sustaining')),
  provider text not null default 'stub',
  status text not null default 'pending' check (status in ('pending', 'signed', 'declined')),
  sign_url text not null,
  stallion_slot_id uuid references public.challenge_stallion_slots(id) on delete set null,
  nomination_id uuid references public.challenge_nominations(id) on delete set null,
  created_at timestamptz not null default now()
);

create table if not exists public.challenge_connect_accounts (
  user_id uuid primary key references public.accounts(id) on delete cascade,
  stripe_account_id text,
  connect_status text not null default 'not_configured'
    check (connect_status in ('not_configured', 'pending', 'ready', 'restricted')),
  w9_status text not null default 'not_started'
    check (w9_status in ('not_started', 'pending', 'verified')),
  updated_at timestamptz not null default now()
);

create table if not exists public.challenge_sync_runs (
  id uuid primary key default gen_random_uuid(),
  race_date date not null,
  source text not null default 'fixture',
  fetched integer not null default 0,
  matched integer not null default 0,
  upserted integer not null default 0,
  unmatched integer not null default 0,
  created_at timestamptz not null default now()
);

create table if not exists public.challenge_quarter_locks (
  quarter_id text primary key check (quarter_id ~ '^[0-9]{4}-Q[1-4]$'),
  status text not null default 'provisional' check (status in ('provisional', 'locked', 'disbursed')),
  provisional_started_at timestamptz not null default now(),
  provisional_until timestamptz not null,
  locked_at timestamptz,
  disbursed_at timestamptz
);

create table if not exists public.challenge_disbursements (
  id uuid primary key default gen_random_uuid(),
  quarter_id text not null check (quarter_id ~ '^[0-9]{4}-Q[1-4]$'),
  payout_id uuid not null references public.challenge_quarterly_payouts(id) on delete cascade,
  horse_id uuid not null references public.owner_horses(id) on delete cascade,
  stakeholder text not null check (stakeholder in ('owner', 'breeder', 'stallion', 'trainer', 'jockey')),
  user_id uuid references public.accounts(id) on delete set null,
  amount numeric(12,2) not null check (amount >= 0),
  status text not null default 'dry_run' check (status in ('dry_run', 'pending', 'sent', 'skipped')),
  stripe_transfer_id text,
  idempotency_key text not null unique,
  created_at timestamptz not null default now()
);

create index if not exists challenge_disbursements_quarter
  on public.challenge_disbursements (quarter_id, status);

alter table public.challenge_slot_waitlist enable row level security;
alter table public.challenge_payments enable row level security;
alter table public.challenge_stripe_events enable row level security;
alter table public.challenge_esign_envelopes enable row level security;
alter table public.challenge_connect_accounts enable row level security;
alter table public.challenge_sync_runs enable row level security;
alter table public.challenge_quarter_locks enable row level security;
alter table public.challenge_disbursements enable row level security;

revoke all on public.challenge_slot_waitlist, public.challenge_payments, public.challenge_stripe_events,
  public.challenge_esign_envelopes, public.challenge_connect_accounts, public.challenge_sync_runs,
  public.challenge_quarter_locks, public.challenge_disbursements
  from public, anon, authenticated;
grant select, insert, update, delete on public.challenge_slot_waitlist, public.challenge_payments,
  public.challenge_stripe_events, public.challenge_esign_envelopes, public.challenge_connect_accounts,
  public.challenge_sync_runs, public.challenge_quarter_locks, public.challenge_disbursements
  to service_role;

notify pgrst, 'reload schema';
commit;
