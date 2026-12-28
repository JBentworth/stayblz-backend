-- Drops hybrid breeding columns and ICSI session tracking added by 202612310006.
-- Apply only after this API no longer writes those fields, and only with approval.
begin;

alter table public.repro_frozen_embryos drop column if exists icsi_session_id;
drop table if exists public.repro_icsi_sessions;

alter table public.repro_embryo_transfers drop constraint if exists repro_et_location_name_check;
alter table public.repro_embryo_transfers drop constraint if exists repro_et_provider_name_check;
alter table public.repro_embryo_transfers drop constraint if exists repro_et_service_mode_check;
alter table public.repro_embryo_transfers
  drop column if exists location_name,
  drop column if exists provider_name,
  drop column if exists service_mode;

alter table public.repro_mare_checks drop constraint if exists repro_mare_checks_location_name_check;
alter table public.repro_mare_checks drop constraint if exists repro_mare_checks_provider_name_check;
alter table public.repro_mare_checks drop constraint if exists repro_mare_checks_service_mode_check;
alter table public.repro_mare_checks
  drop column if exists location_name,
  drop column if exists provider_name,
  drop column if exists service_mode;

alter table public.repro_cycles drop constraint if exists repro_cycles_location_name_check;
alter table public.repro_cycles drop constraint if exists repro_cycles_provider_name_check;
alter table public.repro_cycles drop constraint if exists repro_cycles_service_mode_check;
alter table public.repro_cycles
  drop column if exists location_name,
  drop column if exists provider_name,
  drop column if exists service_mode;

alter table public.repro_mares drop constraint if exists repro_mares_location_name_check;
alter table public.repro_mares drop constraint if exists repro_mares_provider_name_check;
alter table public.repro_mares drop constraint if exists repro_mares_service_mode_check;
alter table public.repro_mares
  drop column if exists billing_client_id,
  drop column if exists location_name,
  drop column if exists provider_name,
  drop column if exists service_mode;

notify pgrst, 'reload schema';
commit;
