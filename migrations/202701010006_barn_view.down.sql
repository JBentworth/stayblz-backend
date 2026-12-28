-- Drops Stayblz Barn View tables added by 202701010006.
-- Apply only after this API is no longer deployed, and only with approval.

begin;

drop table if exists public.camera_access_grants;
drop table if exists public.camera_ai_events;
drop table if exists public.barn_camera_horses;
drop table if exists public.barn_cameras;
drop table if exists public.barn_bridges;

notify pgrst, 'reload schema';
commit;
