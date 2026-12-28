-- Hybrid ranch + outsourced breeding. Apply after 202612310001_reproduction.sql.
-- Deploy does not apply this file. Safe to re-run. Adds columns and one table; removes no data.
begin;

alter table public.repro_mares
  add column if not exists service_mode text not null default 'in_house',
  add column if not exists provider_name text,
  add column if not exists location_name text,
  add column if not exists billing_client_id uuid references public.billing_clients(id) on delete set null;

alter table public.repro_mares drop constraint if exists repro_mares_service_mode_check;
alter table public.repro_mares
  add constraint repro_mares_service_mode_check
  check (service_mode in ('in_house', 'outsourced'));
alter table public.repro_mares drop constraint if exists repro_mares_provider_name_check;
alter table public.repro_mares
  add constraint repro_mares_provider_name_check
  check (provider_name is null or char_length(provider_name) <= 120);
alter table public.repro_mares drop constraint if exists repro_mares_location_name_check;
alter table public.repro_mares
  add constraint repro_mares_location_name_check
  check (location_name is null or char_length(location_name) <= 120);

alter table public.repro_cycles
  add column if not exists service_mode text not null default 'in_house',
  add column if not exists provider_name text,
  add column if not exists location_name text;
alter table public.repro_cycles drop constraint if exists repro_cycles_service_mode_check;
alter table public.repro_cycles
  add constraint repro_cycles_service_mode_check
  check (service_mode in ('in_house', 'outsourced'));
alter table public.repro_cycles drop constraint if exists repro_cycles_provider_name_check;
alter table public.repro_cycles
  add constraint repro_cycles_provider_name_check
  check (provider_name is null or char_length(provider_name) <= 120);
alter table public.repro_cycles drop constraint if exists repro_cycles_location_name_check;
alter table public.repro_cycles
  add constraint repro_cycles_location_name_check
  check (location_name is null or char_length(location_name) <= 120);

alter table public.repro_mare_checks
  add column if not exists service_mode text not null default 'in_house',
  add column if not exists provider_name text,
  add column if not exists location_name text;
alter table public.repro_mare_checks drop constraint if exists repro_mare_checks_service_mode_check;
alter table public.repro_mare_checks
  add constraint repro_mare_checks_service_mode_check
  check (service_mode in ('in_house', 'outsourced'));
alter table public.repro_mare_checks drop constraint if exists repro_mare_checks_provider_name_check;
alter table public.repro_mare_checks
  add constraint repro_mare_checks_provider_name_check
  check (provider_name is null or char_length(provider_name) <= 120);
alter table public.repro_mare_checks drop constraint if exists repro_mare_checks_location_name_check;
alter table public.repro_mare_checks
  add constraint repro_mare_checks_location_name_check
  check (location_name is null or char_length(location_name) <= 120);

alter table public.repro_embryo_transfers
  add column if not exists service_mode text not null default 'in_house',
  add column if not exists provider_name text,
  add column if not exists location_name text;
alter table public.repro_embryo_transfers drop constraint if exists repro_et_service_mode_check;
alter table public.repro_embryo_transfers
  add constraint repro_et_service_mode_check
  check (service_mode in ('in_house', 'outsourced'));
alter table public.repro_embryo_transfers drop constraint if exists repro_et_provider_name_check;
alter table public.repro_embryo_transfers
  add constraint repro_et_provider_name_check
  check (provider_name is null or char_length(provider_name) <= 120);
alter table public.repro_embryo_transfers drop constraint if exists repro_et_location_name_check;
alter table public.repro_embryo_transfers
  add constraint repro_et_location_name_check
  check (location_name is null or char_length(location_name) <= 120);

create table if not exists public.repro_icsi_sessions (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid not null references public.member_stables(id) on delete cascade,
  donor_horse_id uuid references public.member_horses(id) on delete set null,
  donor_name text not null check (char_length(btrim(donor_name)) between 1 and 120),
  stallion_name text not null check (char_length(btrim(stallion_name)) between 1 and 120),
  aspiration_date date,
  service_mode text not null default 'outsourced'
    check (service_mode in ('in_house', 'outsourced')),
  clinic_name text check (clinic_name is null or char_length(clinic_name) <= 120),
  lab_name text check (lab_name is null or char_length(lab_name) <= 120),
  oocytes_collected integer check (oocytes_collected is null or oocytes_collected between 0 and 200),
  oocytes_matured integer check (oocytes_matured is null or oocytes_matured between 0 and 200),
  cleaved_count integer check (cleaved_count is null or cleaved_count between 0 and 200),
  embryos_produced integer check (embryos_produced is null or embryos_produced between 0 and 200),
  status text not null default 'scheduled'
    check (status in ('scheduled', 'aspirated', 'in_lab', 'embryos_frozen', 'transferred', 'failed', 'canceled')),
  ownership text not null default 'stable' check (ownership in ('stable', 'client')),
  billing_client_id uuid references public.billing_clients(id) on delete set null,
  notes text check (notes is null or char_length(notes) <= 4000),
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists repro_icsi_stable_status
  on public.repro_icsi_sessions (stable_id, status, aspiration_date desc);
create index if not exists repro_icsi_donor
  on public.repro_icsi_sessions (donor_horse_id)
  where donor_horse_id is not null;
create index if not exists repro_icsi_client
  on public.repro_icsi_sessions (billing_client_id)
  where billing_client_id is not null;

alter table public.repro_frozen_embryos
  add column if not exists icsi_session_id uuid references public.repro_icsi_sessions(id) on delete set null;
create index if not exists repro_frozen_icsi
  on public.repro_frozen_embryos (icsi_session_id)
  where icsi_session_id is not null;

alter table public.repro_icsi_sessions enable row level security;
revoke all on public.repro_icsi_sessions from public, anon, authenticated;
grant select, insert, update, delete on public.repro_icsi_sessions to service_role;

notify pgrst, 'reload schema';
commit;
