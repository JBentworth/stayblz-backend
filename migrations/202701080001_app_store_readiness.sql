-- App Store readiness: content reports, Sign in with Apple, and Apple in-app purchases.
-- Additive. Not applied by deploy. Safe to re-run.
-- Apply by hand with Actions → "Apply App Store readiness migration".

begin;

create table if not exists public.content_reports (
  id uuid primary key default gen_random_uuid(),
  reporter_id uuid not null references public.accounts(id) on delete cascade,
  target_type text not null check (target_type in ('post', 'profile', 'message', 'listing', 'user')),
  target_id text not null check (char_length(target_id) between 1 and 80),
  reason text not null check (reason in ('spam', 'harassment', 'scam', 'inappropriate', 'other')),
  note text not null default '' check (char_length(note) <= 1000),
  status text not null default 'open' check (status in ('open', 'dismissed', 'actioned')),
  resolution text not null default '' check (char_length(resolution) <= 500),
  resolved_by uuid references public.accounts(id) on delete set null,
  created_at timestamptz not null default now(),
  resolved_at timestamptz
);
create index if not exists content_reports_open_idx
  on public.content_reports (created_at desc)
  where status = 'open';
create index if not exists content_reports_reporter_idx
  on public.content_reports (reporter_id, created_at desc);

alter table public.community_posts
  add column if not exists hidden_at timestamptz;

create table if not exists public.account_apple_links (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts(id) on delete cascade,
  apple_sub text not null unique check (char_length(apple_sub) between 8 and 255),
  email text not null default '' check (char_length(email) <= 254),
  created_at timestamptz not null default now(),
  last_used_at timestamptz
);
create index if not exists account_apple_links_account_idx
  on public.account_apple_links (account_id);

create table if not exists public.apple_iap_transactions (
  transaction_id text primary key check (char_length(transaction_id) between 1 and 80),
  original_transaction_id text not null check (char_length(original_transaction_id) between 1 and 80),
  account_id uuid not null references public.accounts(id) on delete cascade,
  apple_product_id text not null check (char_length(apple_product_id) between 3 and 120),
  product_key text not null check (char_length(product_key) between 2 and 80),
  target_id text not null default '' check (char_length(target_id) <= 80),
  environment text not null default 'Sandbox' check (environment in ('Sandbox', 'Production', 'Xcode', 'LocalTesting')),
  expires_at timestamptz,
  revoked_at timestamptz,
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists apple_iap_transactions_account_idx
  on public.apple_iap_transactions (account_id, created_at desc);
create index if not exists apple_iap_transactions_original_idx
  on public.apple_iap_transactions (original_transaction_id);

create table if not exists public.apple_iap_entitlements (
  account_id uuid not null references public.accounts(id) on delete cascade,
  entitlement text not null check (char_length(entitlement) between 2 and 80),
  expires_at timestamptz,
  source_transaction_id text not null default '',
  updated_at timestamptz not null default now(),
  primary key (account_id, entitlement)
);

alter table public.content_reports enable row level security;
alter table public.account_apple_links enable row level security;
alter table public.apple_iap_transactions enable row level security;
alter table public.apple_iap_entitlements enable row level security;
revoke all on public.content_reports, public.account_apple_links, public.apple_iap_transactions, public.apple_iap_entitlements from public, anon, authenticated;
grant select, insert, update, delete on public.content_reports, public.account_apple_links, public.apple_iap_transactions, public.apple_iap_entitlements to service_role;

commit;
