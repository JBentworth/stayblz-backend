-- Cached in-app race charts for the public horse page.
-- Additive. Deploy does not apply this file. Safe to re-run.
-- A field the source did not publish stays null. Nothing here is invented.
-- FormFav answers stay in the existing formfav_archive tables; this table stores
-- the trimmed chart the horse page reads.

begin;

create table if not exists public.horse_race_charts (
  code text not null check (code in ('gallops', 'harness')),
  race_date date not null,
  track_norm text not null check (char_length(track_norm) between 1 and 120),
  race_number integer not null check (race_number >= 1 and race_number <= 30),
  track_name text check (track_name is null or char_length(track_name) <= 120),
  payload jsonb not null default '{}'::jsonb check (jsonb_typeof(payload) = 'object'),
  source text not null check (char_length(source) between 1 and 40),
  fetched_at timestamptz not null default now(),
  primary key (code, race_date, track_norm, race_number)
);

create index if not exists horse_race_charts_date
  on public.horse_race_charts (race_date desc);

alter table public.horse_race_charts enable row level security;

revoke all on public.horse_race_charts from public, anon, authenticated;
grant select, insert, update, delete on public.horse_race_charts to service_role;

notify pgrst, 'reload schema';
commit;
