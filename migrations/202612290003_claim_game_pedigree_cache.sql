-- NOT applied to production. Apply after 202612280014_claim_game_horse_black_type.sql.
-- Deploy does not apply this file. Safe to re-run.
--
-- One row per horse or dam name. PedigreeQuery fills write here so a restart
-- does not drop black type already read. Null black-type flags mean unknown.
-- own_checked / dam_checked mean a source page or stored record was actually read.
-- A blocked fetch stays unchecked. Nothing in this table is invented.

begin;

create table if not exists public.claim_game_pedigree_cache (
  name_key text primary key check (char_length(name_key) between 2 and 180),
  horse_name text not null check (char_length(btrim(horse_name)) between 1 and 200),
  sex text check (sex is null or char_length(sex) <= 40),
  sire text check (sire is null or char_length(sire) <= 120),
  dam text check (dam is null or char_length(dam) <= 120),
  dam_sire text check (dam_sire is null or char_length(dam_sire) <= 120),
  own_black_type boolean,
  own_black_type_text text check (own_black_type_text is null or char_length(own_black_type_text) <= 400),
  dam_black_type boolean,
  dam_black_type_text text check (dam_black_type_text is null or char_length(dam_black_type_text) <= 400),
  own_checked boolean not null default false,
  dam_checked boolean not null default false,
  source text check (source is null or char_length(source) <= 80),
  last_status integer,
  updated_at timestamptz not null default now()
);

alter table public.claim_game_pedigree_cache enable row level security;

revoke all on public.claim_game_pedigree_cache from public, anon, authenticated;
grant select, insert, update, delete on public.claim_game_pedigree_cache to service_role;

notify pgrst, 'reload schema';
commit;
