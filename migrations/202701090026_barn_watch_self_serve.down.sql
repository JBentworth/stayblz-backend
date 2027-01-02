-- Reverses 202701090026. Leaves the 004 device, discovered, and added-camera tables
-- and any rows already stored there. Does not delete barn camera history.

drop table if exists public.barn_watch_capacity_notices;
drop table if exists public.barn_watch_pairing_codes;

alter table public.barn_watch_devices
  drop column if exists revoked_at,
  drop column if exists revoked_by;

alter table public.barn_watch_discovered_cameras
  drop column if exists recorder_id,
  drop column if exists channel_number,
  drop column if exists battery,
  drop column if exists foal_watch_suitable,
  drop column if exists device_id;

alter table public.barn_watch_added_cameras
  drop column if exists mode,
  drop column if exists status,
  drop column if exists recorder_id,
  drop column if exists channel_number,
  drop column if exists model,
  drop column if exists battery,
  drop column if exists stream_source,
  drop column if exists bridge_device_id,
  drop column if exists stream_name,
  drop column if exists removed_at,
  drop column if exists created_at,
  drop column if exists updated_at;

notify pgrst, 'reload schema';
