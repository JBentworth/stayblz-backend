-- NOT applied to production. Apply after 202612280002_claim_game.sql. Safe to re-run.
--
-- Monthly Claim Game trainer lists, one row per track. The API writes a row on
-- the first successful read of a Denver calendar month and serves that row for
-- the rest of the month. A missing table leaves the route reading race cards
-- live, the same way it did before this snapshot.

begin;

create table if not exists public.claim_game_track_trainer_snapshots (
  track_key text primary key check (char_length(track_key) between 2 and 120),
  track text not null check (char_length(btrim(track)) between 2 and 120),
  matched_track text check (matched_track is null or char_length(matched_track) <= 120),
  website text check (website is null or char_length(website) <= 300),
  trainers jsonb not null default '[]'::jsonb check (jsonb_typeof(trainers) = 'array'),
  snapshot_month text not null check (snapshot_month ~ '^[0-9]{4}-[0-9]{2}$'),
  updated_at timestamptz not null default now()
);

alter table public.claim_game_track_trainer_snapshots enable row level security;

revoke all on public.claim_game_track_trainer_snapshots from public, anon, authenticated;
grant select, insert, update, delete on public.claim_game_track_trainer_snapshots to service_role;

notify pgrst, 'reload schema';
commit;
