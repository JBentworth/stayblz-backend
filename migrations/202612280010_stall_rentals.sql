-- NOT applied to production. Apply after 202612280009_claim_game_scout_rules.sql. Safe to re-run.
--
-- Stall rentals between Stayblz members. A landlord records stalls, a monthly
-- price per stall for that rental, and dates. Monthly charges and recorded
-- payments stay on this ledger. Nothing here charges a card or moves money.
--
-- Barn billing tables (billing_invoices, billing_payments, billing_clients,
-- billing_ledger) stay unused: they belong to a stable's Barn Office, processor
-- invoices, and stable payouts.

begin;

create table if not exists public.stall_rentals (
  id uuid primary key default gen_random_uuid(),
  landlord_user_id uuid not null,
  renter_user_id uuid,
  renter_name text not null check (length(btrim(renter_name)) between 1 and 120),
  stall_count integer not null check (stall_count between 1 and 500),
  price_cents_per_stall bigint not null check (price_cents_per_stall between 0 and 100000000),
  start_on date not null,
  end_on date,
  notes text not null default '' check (length(notes) <= 1000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (end_on is null or end_on >= start_on),
  check (renter_user_id is null or renter_user_id <> landlord_user_id)
);

create index if not exists stall_rentals_landlord on public.stall_rentals (landlord_user_id, created_at desc);
create index if not exists stall_rentals_renter on public.stall_rentals (renter_user_id, created_at desc)
  where renter_user_id is not null;

create table if not exists public.stall_rental_charges (
  id uuid primary key default gen_random_uuid(),
  rental_id uuid not null references public.stall_rentals(id) on delete cascade,
  period_start date not null,
  period_end date not null,
  stall_count integer not null check (stall_count between 1 and 500),
  price_cents_per_stall bigint not null check (price_cents_per_stall between 0 and 100000000),
  amount_cents bigint not null check (amount_cents >= 0),
  created_at timestamptz not null default now(),
  unique (rental_id, period_start),
  check (period_end >= period_start),
  check (amount_cents = stall_count * price_cents_per_stall)
);

create index if not exists stall_rental_charges_rental on public.stall_rental_charges (rental_id, period_start);

create table if not exists public.stall_rental_payments (
  id uuid primary key default gen_random_uuid(),
  rental_id uuid not null references public.stall_rentals(id) on delete cascade,
  amount_cents bigint not null check (amount_cents > 0 and amount_cents <= 1000000000),
  direction text not null check (direction in ('renter_to_landlord', 'landlord_to_renter')),
  method text not null check (method in ('cash', 'check', 'bank_transfer', 'other')),
  paid_on date not null,
  reference text not null default '' check (length(reference) <= 80),
  note text not null default '' check (length(note) <= 300),
  recorded_by uuid not null,
  created_at timestamptz not null default now()
);

create index if not exists stall_rental_payments_rental on public.stall_rental_payments (rental_id, paid_on desc, created_at desc);

alter table public.stall_rentals enable row level security;
alter table public.stall_rental_charges enable row level security;
alter table public.stall_rental_payments enable row level security;

revoke all on public.stall_rentals, public.stall_rental_charges, public.stall_rental_payments from public, anon, authenticated;
grant select, insert, update, delete on public.stall_rentals, public.stall_rental_charges, public.stall_rental_payments to service_role;

notify pgrst, 'reload schema';
commit;
