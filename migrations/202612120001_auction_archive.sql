-- Auction catalog archive and sales history. Thoroughbred (TB) and Quarter Horse (QH) stay in
-- separate houses and sales; a trigger refuses a sale or hip that crosses that line.
-- Apply after 202612110005_stallion_roster_details.sql. Safe to run again.
-- Project ref sxeienenawvnysnrtgyd. This file does not change a remote database by itself.
--
-- Facts are read through the API. Browser roles have no table grants (tests/security.test.cjs).
-- The API never returns private_storage_path, extracted_text, or a stored photo's path, hash or size.
-- hip_matches is the superadmin review queue.
-- PDFs live in the private bucket auction-catalogs. Conformation photos live in the private bucket
-- auction-photos. Neither bucket is public. A superadmin JWT may read those objects; everyone else
-- goes through the API, which signs a short-lived URL only for a superadmin.
begin;

-- ---------- Tables ----------

create table if not exists public.auction_houses (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(btrim(name)) between 2 and 120),
  slug text not null unique check (slug ~ '^[a-z0-9-]{2,40}$'),
  breed text not null check (breed in ('TB', 'QH')),
  website text not null default '' check (website = '' or (length(website) <= 300 and website ~ '^https://')),
  terms_url text not null default '' check (terms_url = '' or (length(terms_url) <= 300 and terms_url ~ '^https://')),
  created_at timestamptz not null default now()
);

create table if not exists public.auction_sales (
  id uuid primary key default gen_random_uuid(),
  house_id uuid not null references public.auction_houses(id) on delete restrict,
  breed text not null check (breed in ('TB', 'QH')),
  sale_code text not null check (sale_code ~ '^[A-Za-z0-9_-]{1,32}$'),
  name text not null check (length(btrim(name)) between 2 and 160),
  year integer not null check (year between 1980 and 2100),
  start_date date,
  end_date date,
  catalog_url text not null default '' check (catalog_url = '' or (length(catalog_url) <= 500 and catalog_url ~ '^https://')),
  results_url text not null default '' check (results_url = '' or (length(results_url) <= 500 and results_url ~ '^https://')),
  source text not null check (source ~ '^[a-z0-9_-]{2,32}$'),
  created_at timestamptz not null default now(),
  unique (house_id, year, sale_code),
  check (start_date is null or end_date is null or start_date <= end_date)
);
create index if not exists auction_sales_house on public.auction_sales (house_id, year desc);

create table if not exists public.auction_hips (
  id uuid primary key default gen_random_uuid(),
  sale_id uuid not null references public.auction_sales(id) on delete cascade,
  -- Copied from the sale so a match can filter TB/QH without joining. The trigger keeps it honest.
  breed text not null check (breed in ('TB', 'QH')),
  hip text not null check (hip ~ '^[0-9]{1,5}[A-Za-z]?$'),
  hip_num integer check (hip_num between 0 and 99999),
  horse_name text not null default '' check (length(horse_name) <= 80),
  registration_number text not null default '' check (length(registration_number) <= 40),
  registration_key text not null default '' check (registration_key ~ '^[A-Z0-9]{0,40}$'),
  sex text not null default '' check (length(sex) <= 20),
  color text not null default '' check (length(color) <= 40),
  foaling_date date,
  foaling_year integer check (foaling_year is null or foaling_year between 1980 and 2100),
  sire text not null default '' check (length(sire) <= 80),
  dam text not null default '' check (length(dam) <= 80),
  damsire text not null default '' check (length(damsire) <= 80),
  name_key text not null default '' check (length(name_key) <= 80),
  sire_key text not null default '' check (length(sire_key) <= 80),
  dam_key text not null default '' check (length(dam_key) <= 80),
  state_bred text not null default '' check (length(state_bred) <= 40),
  consignor text not null default '' check (length(consignor) <= 160),
  barn text not null default '' check (length(barn) <= 40),
  in_foal_to text not null default '' check (length(in_foal_to) <= 80),
  cover_date date,
  sire_summary jsonb not null default '{}' check (jsonb_typeof(sire_summary) = 'object' and octet_length(sire_summary::text) <= 20000),
  dam_produce jsonb not null default '{}' check (jsonb_typeof(dam_produce) = 'object' and octet_length(dam_produce::text) <= 40000),
  family_black_type jsonb not null default '[]' check (jsonb_typeof(family_black_type) = 'array' and octet_length(family_black_type::text) <= 80000),
  source_pdf_url text not null default '' check (source_pdf_url = '' or (length(source_pdf_url) <= 500 and source_pdf_url ~ '^https://')),
  -- Private. Not granted to anon or authenticated.
  private_storage_path text check (private_storage_path is null or private_storage_path ~ '^[0-9a-f-]{36}/[0-9]{1,5}[A-Za-z]?\.pdf$'),
  extracted_text text not null default '' check (length(extracted_text) <= 200000),
  parse_version integer not null default 0 check (parse_version between 0 and 1000),
  fetched_at timestamptz,
  created_at timestamptz not null default now(),
  unique (sale_id, hip)
);
create index if not exists auction_hips_sale on public.auction_hips (sale_id, hip_num, hip);
create index if not exists auction_hips_name on public.auction_hips (breed, name_key, foaling_year) where name_key <> '';
create index if not exists auction_hips_parents on public.auction_hips (breed, sire_key, dam_key, foaling_year) where sire_key <> '' and dam_key <> '';
create index if not exists auction_hips_registration on public.auction_hips (breed, registration_key) where registration_key <> '';

create table if not exists public.auction_media_links (
  id uuid primary key default gen_random_uuid(),
  hip_id uuid not null references public.auction_hips(id) on delete cascade,
  type text not null check (type in ('photo', 'walk_video', 'breeze')),
  url text not null check (length(url) between 8 and 1000 and url ~ '^https://'),
  host text not null default '' check (length(host) <= 200),
  credit text not null default '' check (length(credit) <= 160),
  public_ok boolean not null default false,
  -- Set only for a conformation photo that was saved in auction-photos. Videos stay null.
  private_storage_path text check (
    private_storage_path is null
    or private_storage_path ~ '^[0-9a-f-]{36}/[0-9]{1,5}[A-Za-z]?/[a-f0-9]{64}\.(jpg|png|webp|gif)$'
  ),
  content_type text check (content_type is null or content_type in ('image/jpeg', 'image/png', 'image/webp', 'image/gif')),
  bytes integer check (bytes is null or bytes between 1 and 8388608),
  sha256 text check (sha256 is null or sha256 ~ '^[a-f0-9]{64}$'),
  downloaded_at timestamptz,
  created_at timestamptz not null default now(),
  unique (hip_id, type, url),
  check (type = 'photo' or private_storage_path is null),
  check (
    (private_storage_path is null and content_type is null and bytes is null and sha256 is null and downloaded_at is null)
    or (private_storage_path is not null and content_type is not null and bytes is not null and sha256 is not null and downloaded_at is not null)
  )
);
create index if not exists auction_media_hip on public.auction_media_links (hip_id, type);

create table if not exists public.sales_history (
  id uuid primary key default gen_random_uuid(),
  hip_id uuid not null unique references public.auction_hips(id) on delete cascade,
  horse_id uuid references public.racing_horses(id) on delete set null,
  stallion_id uuid references public.stallions(id) on delete set null,
  owner_horse_id uuid references public.owner_horses(id) on delete set null,
  sale_id uuid not null references public.auction_sales(id) on delete cascade,
  sale_date date,
  hip text not null check (hip ~ '^[0-9]{1,5}[A-Za-z]?$'),
  status text not null check (status in ('sold', 'rna', 'out', 'private_sale')),
  price numeric(14, 2) check (price is null or (price >= 0 and price <= 1000000000)),
  currency text not null default 'USD' check (currency ~ '^[A-Z]{3}$'),
  buyer text not null default '' check (length(buyer) <= 160),
  consignor text not null default '' check (length(consignor) <= 160),
  source text not null check (source ~ '^[a-z0-9_-]{2,32}$'),
  source_url text not null default '' check (source_url = '' or (length(source_url) <= 500 and source_url ~ '^https://')),
  created_at timestamptz not null default now(),
  unique (sale_id, hip)
);
create index if not exists sales_history_horse on public.sales_history (horse_id, sale_date desc) where horse_id is not null;
create index if not exists sales_history_stallion on public.sales_history (stallion_id, sale_date desc) where stallion_id is not null;
create index if not exists sales_history_owner_horse on public.sales_history (owner_horse_id, sale_date desc) where owner_horse_id is not null;

create table if not exists public.hip_matches (
  id uuid primary key default gen_random_uuid(),
  hip_id uuid not null references public.auction_hips(id) on delete cascade,
  horse_id uuid references public.racing_horses(id) on delete cascade,
  stallion_id uuid references public.stallions(id) on delete cascade,
  owner_horse_id uuid references public.owner_horses(id) on delete cascade,
  score numeric(4, 3) not null check (score >= 0 and score <= 1),
  method text not null check (method in ('aqha', 'name_year', 'sire_dam_year')),
  confirmed boolean not null default false,
  rejected boolean not null default false,
  reviewed_by uuid references public.accounts(id) on delete set null,
  reviewed_at timestamptz,
  created_at timestamptz not null default now(),
  check (((horse_id is not null)::int + (stallion_id is not null)::int + (owner_horse_id is not null)::int) = 1),
  check (not (confirmed and rejected))
);
create unique index if not exists hip_matches_horse on public.hip_matches (hip_id, horse_id) where horse_id is not null;
create unique index if not exists hip_matches_stallion on public.hip_matches (hip_id, stallion_id) where stallion_id is not null;
create unique index if not exists hip_matches_owner on public.hip_matches (hip_id, owner_horse_id) where owner_horse_id is not null;
create index if not exists hip_matches_queue on public.hip_matches (score desc) where confirmed = false and rejected = false;

-- ---------- Breed stays on its own side of the track ----------

create or replace function public.auction_sale_breed_check() returns trigger
language plpgsql set search_path = '' as $$
declare house_breed text;
begin
  select breed into house_breed from public.auction_houses where id = new.house_id;
  if house_breed is null then raise exception 'sale_missing'; end if;
  if new.breed is distinct from house_breed then raise exception 'breed_mismatch'; end if;
  return new;
end $$;

create or replace function public.auction_hip_breed_check() returns trigger
language plpgsql set search_path = '' as $$
declare sale_breed text;
begin
  select breed into sale_breed from public.auction_sales where id = new.sale_id;
  if sale_breed is null then raise exception 'sale_missing'; end if;
  if new.breed is null then new.breed := sale_breed; end if;
  if new.breed is distinct from sale_breed then raise exception 'breed_mismatch'; end if;
  return new;
end $$;

drop trigger if exists auction_sales_breed on public.auction_sales;
create trigger auction_sales_breed before insert or update of house_id, breed on public.auction_sales
  for each row execute function public.auction_sale_breed_check();

drop trigger if exists auction_hips_breed on public.auction_hips;
create trigger auction_hips_breed before insert or update of sale_id, breed on public.auction_hips
  for each row execute function public.auction_hip_breed_check();

revoke all on function public.auction_sale_breed_check() from public, anon, authenticated;
revoke all on function public.auction_hip_breed_check() from public, anon, authenticated;

-- ---------- RLS ----------
-- Same rule as the rest of Stayblz: the browser roles have no grants. The API (service role) is what
-- publishes facts, and it never selects private_storage_path or extracted_text for a public response.
-- A policy without a grant would not be reachable; leaving the grants off keeps tests/security.test.cjs
-- and the Supabase API from exposing these tables directly.

do $$ declare t text; begin
  foreach t in array array['auction_houses', 'auction_sales', 'auction_hips', 'auction_media_links', 'sales_history', 'hip_matches'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
  end loop;
end $$;

-- ---------- Private buckets ----------
-- The local test database has a stand-in storage.buckets and no storage.objects. Production Supabase has both.

do $$ begin
  if to_regclass('storage.buckets') is not null then
    insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
    values
      ('auction-catalogs', 'auction-catalogs', false, 20971520, array['application/pdf']),
      ('auction-photos', 'auction-photos', false, 8388608, array['image/jpeg', 'image/png', 'image/webp', 'image/gif'])
    on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;
  end if;
end $$;

-- Direct bucket read for a superadmin session. The API uses the service role to sign URLs instead.
do $$ begin
  if to_regclass('storage.objects') is not null
     and exists (
       select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'auth' and p.proname = 'uid'
     ) then
    create or replace function public.auction_is_superadmin() returns boolean
    language sql stable security definer set search_path = '' as $fn$
      select exists (
        select 1 from public.accounts a
        where a.id = auth.uid() and a.platform_role = 'superadmin' and a.status = 'active'
      )
    $fn$;
    revoke all on function public.auction_is_superadmin() from public, anon, authenticated;
    grant execute on function public.auction_is_superadmin() to authenticated;

    drop policy if exists auction_archive_superadmin_read on storage.objects;
    create policy auction_archive_superadmin_read on storage.objects
      for select to authenticated
      using (
        bucket_id in ('auction-catalogs', 'auction-photos')
        and public.auction_is_superadmin()
      );
  end if;
end $$;

notify pgrst, 'reload schema';
commit;
