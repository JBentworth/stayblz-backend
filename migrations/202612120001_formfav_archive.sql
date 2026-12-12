-- Private archive of FormFav responses Stayblz already fetches (lib/formFavArchive.ts).
-- NOT applied to production. Apply after 202612110005_stallion_roster_details.sql. Safe to re-run.
--
-- FormFav terms 5.4 allow keeping data obtained on the Premium plan indefinitely. That copy stays
-- private: no browser grants, no member or public route, and nothing here is sold or redistributed.
-- The API key is never stored. Identical endpoint + params + response collapse to one row (sha256).
--
-- RLS on, no anon/authenticated/public grants. The API's service role is the only reader and writer.

begin;

create table if not exists public.formfav_archive (
  id bigint generated always as identity primary key,
  endpoint text not null check (char_length(endpoint) between 1 and 200),
  request_params jsonb not null,
  response jsonb not null,
  status_code smallint not null check (status_code between 200 and 299),
  fetched_at timestamptz not null default now(),
  entity_type text check (entity_type is null or char_length(entity_type) between 1 and 40),
  entity_key text check (entity_key is null or char_length(entity_key) between 1 and 300),
  race_date date,
  track text check (track is null or char_length(track) between 1 and 120),
  country text check (country is null or char_length(country) between 2 and 8),
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  unique (sha256)
);

create index if not exists formfav_archive_endpoint on public.formfav_archive (endpoint);
create index if not exists formfav_archive_entity_key on public.formfav_archive (entity_key);
create index if not exists formfav_archive_race_date on public.formfav_archive (race_date);

alter table public.formfav_archive enable row level security;

revoke all on public.formfav_archive from public, anon, authenticated;
revoke all on sequence public.formfav_archive_id_seq from public, anon, authenticated;
grant select, insert, update, delete on public.formfav_archive to service_role;

notify pgrst, 'reload schema';

commit;
