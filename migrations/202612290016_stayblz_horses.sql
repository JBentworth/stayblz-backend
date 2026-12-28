-- Stayblz horse records built from real searches, follows, and horse-page views.
-- Additive. Deploy does not apply this file. Safe to re-run.
-- Search still answers without this table. Nothing here is preloaded.

begin;

create table if not exists public.stayblz_horses (
  id uuid primary key default gen_random_uuid(),
  horse_key text not null check (char_length(horse_key) between 3 and 160),
  code text not null check (code in ('gallops', 'harness')),
  horse_name text not null check (char_length(horse_name) between 1 and 120),
  name_norm text not null check (char_length(name_norm) between 1 and 120),
  sex text check (sex is null or char_length(sex) <= 40),
  foaled_year integer check (foaled_year is null or (foaled_year >= 1900 and foaled_year <= 2100)),
  sire text check (sire is null or char_length(sire) <= 120),
  dam text check (dam is null or char_length(dam) <= 120),
  trainer text check (trainer is null or char_length(trainer) <= 120),
  source text not null check (char_length(source) between 1 and 40),
  external_id text check (external_id is null or char_length(external_id) <= 80),
  last_seen_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists stayblz_horses_horse_key
  on public.stayblz_horses (horse_key);

create unique index if not exists stayblz_horses_external
  on public.stayblz_horses (source, external_id)
  where external_id is not null;

create unique index if not exists stayblz_horses_name_year
  on public.stayblz_horses (code, name_norm, foaled_year)
  where foaled_year is not null;

create index if not exists stayblz_horses_name_norm
  on public.stayblz_horses (name_norm);

create index if not exists stayblz_horses_horse_name_lower
  on public.stayblz_horses (lower(horse_name));

alter table public.stayblz_horses enable row level security;

revoke all on public.stayblz_horses from public, anon, authenticated;
grant select, insert, update, delete on public.stayblz_horses to service_role;

notify pgrst, 'reload schema';
commit;
