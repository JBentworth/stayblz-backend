-- Structured catalog pages for the auction archive. One row per hip. The page is data, not a picture
-- of the auction house's page. Apply after 202612120001_auction_archive.sql. Safe to run again.
-- The API is the only reader. Browser roles have no grants.
begin;

create table if not exists public.auction_catalog_pages (
  hip_id uuid primary key references public.auction_hips(id) on delete cascade,
  source text not null check (source in ('fasig', 'keeneland', 'obs', 'heritage', 'losalamitos')),
  document jsonb not null check (
    jsonb_typeof(document) = 'object'
    and octet_length(document::text) <= 150000
    and document ? 'hip'
    and document ? 'pedigree'
    and document ? 'dams'
    and document ? 'flags'
  ),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.auction_catalog_pages enable row level security;
revoke all on public.auction_catalog_pages from public, anon, authenticated;
grant select, insert, update, delete on public.auction_catalog_pages to service_role;

notify pgrst, 'reload schema';
commit;
