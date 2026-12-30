-- Soft-delete columns for reproduction pregnancies.
-- Additive. Not applied by deploy. Safe to re-run.
-- A unique index is not added here: live duplicate rows must be cleaned first.

begin;

alter table public.repro_pregnancies
  add column if not exists deleted_at timestamptz;

alter table public.repro_pregnancies
  add column if not exists deleted_by uuid references auth.users(id) on delete set null;

create index if not exists repro_pregnancies_live_mare
  on public.repro_pregnancies (carrying_horse_id, conception_date)
  where deleted_at is null;

create index if not exists repro_pregnancies_live_stable
  on public.repro_pregnancies (stable_id, status, expected_foaling_date)
  where deleted_at is null;

notify pgrst, 'reload schema';
commit;
