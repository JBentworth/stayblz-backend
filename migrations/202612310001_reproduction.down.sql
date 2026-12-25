-- Drops Reproduction & Foaling tables added by 202612310001.
-- Apply only after this API is no longer deployed, and only with approval.

begin;

drop table if exists public.repro_frozen_embryos;
drop table if exists public.repro_client_shares;
drop table if exists public.repro_foaling_records;
drop table if exists public.repro_foal_watch_logs;
drop table if exists public.repro_reminders;
drop table if exists public.repro_ultrasound_media;
drop table if exists public.repro_mare_checks;
drop table if exists public.repro_pregnancies;
drop table if exists public.repro_embryo_transfers;
drop table if exists public.repro_cycles;
drop table if exists public.repro_mares;

delete from public.notification_kinds where kind = 'reproduction';
delete from public.notification_categories where key = 'reproduction';

notify pgrst, 'reload schema';
commit;
