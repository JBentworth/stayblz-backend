-- Drops the admin track photo overrides only. Seed photos are untouched.
begin;

drop table if exists public.nomination_track_photo_overrides;

notify pgrst, 'reload schema';
commit;
