-- A buyer keeps a catalog page after one successful charge. Apply after the hip index.
-- No row is captured unless the accuracy gate accepted the page.
begin;

create table if not exists public.catalog_page_purchases (
  id uuid primary key default gen_random_uuid(),
  buyer_id uuid not null references public.accounts(id) on delete cascade,
  hip_index_id uuid not null references public.auction_hip_index(id) on delete restrict,
  catalog_page_id uuid,
  amount_cents integer not null check (amount_cents between 0 and 100000),
  fee_cents integer not null check (fee_cents between 0 and 100000),
  total_cents integer not null check (total_cents between 0 and 200000),
  currency text not null default 'USD' check (currency = 'USD'),
  status text not null check (status in ('authorized', 'captured', 'cancelled', 'refunded')),
  stripe_payment_intent_id text not null default '' check (length(stripe_payment_intent_id) <= 80),
  idempotency_key text not null check (length(idempotency_key) between 8 and 80),
  created_at timestamptz not null default now(),
  captured_at timestamptz,
  refunded_at timestamptz,
  unique (idempotency_key)
);

create unique index if not exists catalog_page_purchases_open
  on public.catalog_page_purchases (buyer_id, hip_index_id)
  where status in ('authorized', 'captured');

alter table public.catalog_page_purchases enable row level security;
revoke all on public.catalog_page_purchases from public, anon, authenticated;
grant select, insert, update, delete on public.catalog_page_purchases to service_role;

notify pgrst, 'reload schema';
commit;
