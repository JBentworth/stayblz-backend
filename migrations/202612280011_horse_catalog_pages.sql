-- Additive. Not applied by deploy. Horse catalog pages still answer if this table is missing.
-- One saved printable catalog-style pedigree page per horse. The API is the only reader.
-- Browser roles have no grants.

begin;

create table if not exists public.horse_catalog_pages (
  id uuid primary key default gen_random_uuid(),
  horse_key text not null unique,
  horse_name text not null,
  official_pdf_url text,
  catalog_data jsonb not null,
  requested_by_user_id text,
  generated_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint horse_catalog_pages_horse_key_len check (char_length(btrim(horse_key)) between 1 and 200),
  constraint horse_catalog_pages_horse_name_len check (char_length(btrim(horse_name)) between 1 and 120),
  constraint horse_catalog_pages_pdf_url check (
    official_pdf_url is null
    or (char_length(official_pdf_url) <= 500 and official_pdf_url ~ '^https://')
  ),
  constraint horse_catalog_pages_catalog_data check (
    jsonb_typeof(catalog_data) = 'object'
    and octet_length(catalog_data::text) <= 200000
  ),
  constraint horse_catalog_pages_requested_by check (
    requested_by_user_id is null
    or char_length(requested_by_user_id) between 1 and 80
  )
);

create index if not exists horse_catalog_pages_horse_key
  on public.horse_catalog_pages (horse_key);

create index if not exists horse_catalog_pages_horse_name_lower
  on public.horse_catalog_pages (lower(horse_name));

alter table public.horse_catalog_pages enable row level security;
revoke all on public.horse_catalog_pages from public, anon, authenticated;
grant select, insert, update, delete on public.horse_catalog_pages to service_role;

notify pgrst, 'reload schema';
commit;
