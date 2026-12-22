-- NOT applied to production. Apply after 202612280004_claim_game_value.sql. Safe to re-run.
-- Deploy does not apply this file.
--
-- One row per horse. Null means unknown. False means a source was read and that
-- result was not on file. True means a stored source recorded that result.
-- The description text is copied from the source record. It is not generated.

begin;

create table if not exists public.claim_game_horse_black_type (
  horse_key text primary key check (char_length(horse_key) between 2 and 180),
  horse_name text not null check (char_length(btrim(horse_name)) between 1 and 200),
  own_stakes_winner boolean,
  own_stakes_placed boolean,
  dam_stakes_winner boolean,
  dam_stakes_placed boolean,
  own_black_type_text text check (own_black_type_text is null or char_length(own_black_type_text) <= 400),
  dam_black_type_text text check (dam_black_type_text is null or char_length(dam_black_type_text) <= 400),
  source text check (source is null or char_length(source) <= 80),
  updated_at timestamptz not null default now()
);

alter table public.claim_game_horse_black_type enable row level security;

revoke all on public.claim_game_horse_black_type from public, anon, authenticated;
grant select, insert, update, delete on public.claim_game_horse_black_type to service_role;

notify pgrst, 'reload schema';
commit;
