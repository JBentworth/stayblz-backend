-- Stayblz horse database: FormFav copies and a pedigree built from several sources.
-- Apply after 202612240001_nomination_reminder_days.sql. Additive. Not applied to production by this file.
begin;

create table if not exists public.formfav_horse_copy (
  formfav_id text primary key check (char_length(formfav_id) between 1 and 200),
  name text not null check (char_length(name) between 1 and 120),
  breed text not null default '' check (char_length(breed) <= 40),
  sex text not null default '' check (char_length(sex) <= 20),
  foal_year integer check (foal_year is null or foal_year between 1900 and 2100),
  sire text not null default '' check (char_length(sire) <= 120),
  dam text not null default '' check (char_length(dam) <= 120),
  country text not null default '' check (char_length(country) <= 8),
  starts integer check (starts is null or starts >= 0),
  wins integer check (wins is null or wins >= 0),
  places integer check (places is null or places >= 0),
  earnings numeric check (earnings is null or earnings >= 0),
  career jsonb not null default '{}',
  source text not null default 'formfav' check (source = 'formfav'),
  fetched_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.formfav_line_copy (
  formfav_id text primary key check (char_length(formfav_id) between 1 and 240),
  horse_id text not null references public.formfav_horse_copy(formfav_id) on delete cascade,
  raced_on date,
  track text not null default '' check (char_length(track) <= 120),
  race_no integer check (race_no is null or race_no between 1 and 40),
  race_name text not null default '' check (char_length(race_name) <= 160),
  distance text not null default '' check (char_length(distance) <= 40),
  surface text not null default '' check (char_length(surface) <= 40),
  finish integer check (finish is null or finish between 1 and 40),
  margin text not null default '' check (char_length(margin) <= 40),
  jockey text not null default '' check (char_length(jockey) <= 120),
  trainer text not null default '' check (char_length(trainer) <= 120),
  prize text not null default '' check (char_length(prize) <= 40),
  source text not null default 'formfav' check (source = 'formfav'),
  fetched_at timestamptz not null default now()
);
create index if not exists formfav_line_copy_horse_idx on public.formfav_line_copy (horse_id, raced_on);

create table if not exists public.formfav_result_copy (
  formfav_id text primary key check (char_length(formfav_id) between 1 and 240),
  raced_on date,
  track text not null default '' check (char_length(track) <= 120),
  race_no integer check (race_no is null or race_no between 1 and 40),
  distance text not null default '' check (char_length(distance) <= 40),
  surface text not null default '' check (char_length(surface) <= 40),
  result_status text not null default '' check (char_length(result_status) <= 20),
  prize text not null default '' check (char_length(prize) <= 40),
  placings jsonb not null default '[]',
  source text not null default 'formfav' check (source = 'formfav'),
  fetched_at timestamptz not null default now()
);

create table if not exists public.formfav_payload_copy (
  formfav_id text primary key check (char_length(formfav_id) between 1 and 200),
  resource text not null check (char_length(resource) between 1 and 80),
  payload jsonb not null,
  source text not null default 'formfav' check (source = 'formfav'),
  fetched_at timestamptz not null default now()
);

create table if not exists public.horses_pedigree (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) between 1 and 120),
  name_key text not null check (char_length(name_key) between 1 and 120),
  sire text not null default '' check (char_length(sire) <= 120),
  sire_key text not null default '' check (char_length(sire_key) <= 120),
  dam text not null default '' check (char_length(dam) <= 120),
  dam_key text not null default '' check (char_length(dam_key) <= 120),
  foal_year integer check (foal_year is null or foal_year between 1900 and 2100),
  breed text not null default '' check (char_length(breed) <= 40),
  source text not null check (source in ('formfav', 'user_confirmed', 'papers', 'existing_stayblz', 'wikidata')),
  confidence integer not null default 50 check (confidence between 0 and 100),
  confirmations integer not null default 0 check (confirmations >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists horses_pedigree_identity_idx
  on public.horses_pedigree (name_key, sire_key, dam_key, coalesce(foal_year, 0), breed);
create index if not exists horses_pedigree_name_idx on public.horses_pedigree (name_key);
create index if not exists horses_pedigree_sire_idx on public.horses_pedigree (sire_key);
create index if not exists horses_pedigree_dam_idx on public.horses_pedigree (dam_key);

create table if not exists public.horses_pedigree_sources (
  id uuid primary key default gen_random_uuid(),
  pedigree_id uuid not null references public.horses_pedigree(id) on delete cascade,
  source text not null check (source in ('formfav', 'user_confirmed', 'papers', 'existing_stayblz', 'wikidata')),
  source_ref text not null default '' check (char_length(source_ref) <= 200),
  detail jsonb not null default '{}',
  created_at timestamptz not null default now(),
  unique (pedigree_id, source, source_ref)
);

create table if not exists public.horses_pedigree_confirmations (
  pedigree_id uuid not null references public.horses_pedigree(id) on delete cascade,
  user_id uuid not null references public.accounts(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (pedigree_id, user_id)
);

do $$
declare t text;
begin
  foreach t in array array[
    'formfav_horse_copy', 'formfav_line_copy', 'formfav_result_copy', 'formfav_payload_copy',
    'horses_pedigree', 'horses_pedigree_sources', 'horses_pedigree_confirmations'
  ] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
  end loop;
end $$;

notify pgrst, 'reload schema';
commit;
