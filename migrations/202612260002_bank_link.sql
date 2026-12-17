-- Linked business bank accounts for a stable. Additive. Not applied by this file.
begin;

create table if not exists public.bank_items (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid not null references public.member_stables(id) on delete cascade,
  plaid_item_id text not null unique check (char_length(plaid_item_id) between 1 and 120),
  access_token_enc text not null check (char_length(access_token_enc) between 20 and 2000),
  institution_name text not null default '' check (char_length(institution_name) <= 160),
  cursor text not null default '' check (char_length(cursor) <= 2000),
  status text not null default 'ok' check (status in ('ok', 'login_required', 'error')),
  last_synced_at timestamptz,
  created_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists bank_items_stable on public.bank_items (stable_id, created_at);

create table if not exists public.bank_accounts (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid not null references public.member_stables(id) on delete cascade,
  item_id uuid not null references public.bank_items(id) on delete cascade,
  plaid_account_id text not null check (char_length(plaid_account_id) between 1 and 120),
  name text not null default '' check (char_length(name) <= 160),
  mask text not null default '' check (char_length(mask) <= 8),
  subtype text not null default '' check (char_length(subtype) <= 40),
  current_cents bigint,
  available_cents bigint,
  unique (item_id, plaid_account_id)
);

create index if not exists bank_accounts_stable on public.bank_accounts (stable_id);

create table if not exists public.bank_transactions (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid not null references public.member_stables(id) on delete cascade,
  account_id uuid not null references public.bank_accounts(id) on delete cascade,
  plaid_transaction_id text not null unique check (char_length(plaid_transaction_id) between 1 and 160),
  pending boolean not null default false,
  removed boolean not null default false,
  amount_cents bigint not null,
  booked_on date not null,
  name text not null default '' check (char_length(name) <= 300),
  merchant_name text not null default '' check (char_length(merchant_name) <= 200),
  plaid_primary text not null default '' check (char_length(plaid_primary) <= 80),
  plaid_detailed text not null default '' check (char_length(plaid_detailed) <= 80),
  category text not null check (char_length(category) between 1 and 40),
  category_locked boolean not null default false,
  horse_id uuid references public.member_horses(id) on delete set null,
  personal boolean not null default false,
  excluded boolean not null default false,
  splits jsonb not null default '[]'::jsonb,
  invoice_id uuid,
  updated_at timestamptz not null default now()
);

create index if not exists bank_transactions_stable_date on public.bank_transactions (stable_id, booked_on desc);

create table if not exists public.bank_rules (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid not null references public.member_stables(id) on delete cascade,
  match_text text not null check (char_length(btrim(match_text)) between 1 and 80),
  category text not null check (char_length(category) between 1 and 40),
  created_at timestamptz not null default now(),
  unique (stable_id, match_text)
);

alter table public.bank_items enable row level security;
alter table public.bank_accounts enable row level security;
alter table public.bank_transactions enable row level security;
alter table public.bank_rules enable row level security;
revoke all on public.bank_items, public.bank_accounts, public.bank_transactions, public.bank_rules from public, anon, authenticated;
grant select, insert, update, delete on public.bank_items, public.bank_accounts, public.bank_transactions, public.bank_rules to service_role;

notify pgrst, 'reload schema';
commit;
