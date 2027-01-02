-- Barn Watch night profile, stored event confidence, and ingest suppression.
-- Additive. Not applied by deploy. 017 is Barn Watch alert control on main.
-- Until this file is applied, profile settings stay on the in-memory monitoring row
-- and ingest still stores events. Missing confidence or zone data fails toward alerting.

begin;

alter table public.barn_watch_monitoring
  add column if not exists profile jsonb;

alter table public.barn_watch_device_events
  add column if not exists confidence numeric;

alter table public.barn_watch_device_events
  add column if not exists suppressed_reason text;

grant select, insert, update, delete on public.barn_watch_monitoring to service_role;
grant select, insert, update, delete on public.barn_watch_device_events to service_role;

notify pgrst, 'reload schema';

commit;
