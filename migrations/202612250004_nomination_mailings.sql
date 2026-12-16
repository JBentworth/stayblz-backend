-- Mail a nomination by cheque after the owner pays. Additive. Not applied by this file.
begin;

create table if not exists public.nomination_mailings (
  id uuid primary key,
  account_id uuid not null references public.accounts(id) on delete cascade,
  horse_id uuid not null references public.owner_horses(id) on delete cascade,
  race_id uuid not null references public.nomination_races(id) on delete cascade,
  status text not null check (status in (
    'pending_payment', 'paid', 'mailing', 'mailed', 'in_transit', 'delivered', 'returned', 'failed', 'refunded'
  )),
  nomination_cents int not null check (nomination_cents >= 0),
  fee_cents int not null check (fee_cents >= 0),
  total_cents int not null check (total_cents = nomination_cents + fee_cents),
  provider_cost_cents int check (provider_cost_cents is null or provider_cost_cents >= 0),
  payee_name text not null check (char_length(payee_name) <= 160),
  mail_name text not null check (char_length(mail_name) <= 160),
  mail_line1 text not null check (char_length(mail_line1) <= 120),
  mail_line2 text not null default '' check (char_length(mail_line2) <= 120),
  mail_city text not null check (char_length(mail_city) <= 80),
  mail_state text not null check (char_length(mail_state) <= 40),
  mail_zip text not null check (char_length(mail_zip) <= 20),
  mail_address text not null check (char_length(mail_address) <= 300),
  horse_name text not null default '' check (char_length(horse_name) <= 120),
  race_name text not null default '' check (char_length(race_name) <= 160),
  owner_name text not null default '' check (char_length(owner_name) <= 160),
  idempotency_key text not null unique check (char_length(idempotency_key) <= 80),
  checkout_ref text not null default '' check (char_length(checkout_ref) <= 120),
  checkout_url text not null default '' check (char_length(checkout_url) <= 500),
  postgrid_id text not null default '' check (char_length(postgrid_id) <= 80),
  tracking text not null default '' check (char_length(tracking) <= 80),
  paid_at timestamptz,
  mailed_at timestamptz,
  delivered_at timestamptz,
  refunded_at timestamptz,
  acknowledged_final_at timestamptz not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists nomination_mailings_open_idx
  on public.nomination_mailings (horse_id, race_id)
  where status in ('pending_payment', 'paid', 'mailing', 'mailed', 'in_transit', 'delivered');

create index if not exists nomination_mailings_account_idx
  on public.nomination_mailings (account_id, created_at desc);

alter table public.nomination_mailings enable row level security;
revoke all on public.nomination_mailings from public, anon, authenticated;
grant select, insert, update, delete on public.nomination_mailings to service_role;

notify pgrst, 'reload schema';
commit;
