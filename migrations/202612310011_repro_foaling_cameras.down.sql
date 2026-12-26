-- Drops AI Foaling Camera Watch tables added by 202612310011.
-- Apply only after this API is no longer deployed, and only with approval.

begin;

drop table if exists public.repro_camera_ai_events;
drop table if exists public.repro_foaling_cameras;

notify pgrst, 'reload schema';
commit;
