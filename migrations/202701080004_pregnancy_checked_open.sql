-- Lets a pregnancy close as checked open and stay in history.
-- Additive. Not applied by deploy. Safe to re-run.
-- Existing statuses stay valid.

begin;

alter table public.repro_pregnancies drop constraint if exists repro_pregnancies_status_check;
alter table public.repro_pregnancies
  add constraint repro_pregnancies_status_check
  check (status in ('in_foal', 'foal_watch', 'foaled', 'lost', 'open'));

notify pgrst, 'reload schema';
commit;
