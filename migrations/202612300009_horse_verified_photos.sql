-- NOT applied to production. Apply after 202612300007_claim_game_watch_status.sql.
-- Deploy does not apply this file. Safe to re-run.
--
-- One verified photo per canonical horse name. A row is stored only after an
-- exact-horse match. Generic, stallion-sire, Getty, AP, wire, stock, and
-- watermarked images are never written here.
-- Rollback: migrations/202612300009_horse_verified_photos.down.sql

begin;

create table if not exists public.horse_verified_photos (
  id uuid primary key default gen_random_uuid(),
  canonical_name text not null
    check (char_length(btrim(canonical_name)) between 2 and 180),
  horse_name text not null
    check (char_length(btrim(horse_name)) between 1 and 200),
  sire text check (sire is null or char_length(sire) <= 80),
  dam text check (dam is null or char_length(dam) <= 80),
  formfav_key text check (formfav_key is null or char_length(formfav_key) between 3 and 120),
  image_url text not null
    check (char_length(image_url) between 12 and 1000 and image_url ~ '^https://'),
  credit text check (credit is null or char_length(credit) <= 200),
  source_url text check (source_url is null or (char_length(source_url) <= 1000 and source_url ~ '^https://')),
  source_type text not null
    check (source_type in ('abr', 'wikimedia', 'owner', 'auction', 'stayblz')),
  verified_match boolean not null default true,
  verified_at timestamptz not null default now(),
  verified_by text check (verified_by is null or char_length(verified_by) <= 80),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists horse_verified_photos_canonical_name
  on public.horse_verified_photos (canonical_name);

create index if not exists horse_verified_photos_formfav_key
  on public.horse_verified_photos (formfav_key)
  where formfav_key is not null;

alter table public.horse_verified_photos enable row level security;

revoke all on public.horse_verified_photos from public, anon, authenticated;
grant select, insert, update, delete on public.horse_verified_photos to service_role;

notify pgrst, 'reload schema';
commit;
