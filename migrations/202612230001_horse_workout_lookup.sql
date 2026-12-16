-- Horse-page workout lookup. Not applied.
-- workout_clip_horses is read by owner_horse_id and by racing_horse_id on each horse page.
-- Those columns had no index. Apply with the API that reads them. Do not apply twice.
begin;

create index if not exists workout_clip_horses_owner_horse_idx
  on public.workout_clip_horses (owner_horse_id)
  where owner_horse_id is not null;

create index if not exists workout_clip_horses_racing_horse_idx
  on public.workout_clip_horses (racing_horse_id)
  where racing_horse_id is not null;

commit;
