-- Additive indexes for public horse pages and nomination reads.
-- Not applied by deploy. Apply with Actions → Apply migration, or a request file under db/apply-requests/.
-- Safe to re-run. Removes no data.

begin;

create index if not exists racing_horses_name_lower
  on public.racing_horses (lower(name));

create index if not exists horse_nominations_horse_race
  on public.horse_nominations (horse_id, race_id);

commit;
