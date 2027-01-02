-- Additive indexes for Jan 2 QA reads: nominations cold load and community people pages.
-- Not applied by deploy. Apply with a request file under db/apply-requests/.
-- Safe to re-run. Removes no data.

begin;

create index if not exists nomination_deadlines_race_status_idx
  on public.nomination_deadlines (race_id, status, verification);

create index if not exists nomination_races_published_track_idx
  on public.nomination_races (status, track_id);

create index if not exists community_follows_followee_idx
  on public.community_follows (followee_id);

create index if not exists owner_horses_owner_idx
  on public.owner_horses (owner_id);

create index if not exists marketplace_listings_name_idx
  on public.marketplace_listings (name);

commit;
