-- Reverses 202701080004_pregnancy_checked_open.sql.
-- Stops if any pregnancy is already checked open, so those rows are not stranded.

begin;

do $$
begin
  if exists (
    select 1 from public.repro_pregnancies
    where status = 'open'
  ) then
    raise exception 'Remove or reopen checked-open pregnancies before reversing this migration.';
  end if;
end $$;

alter table public.repro_pregnancies drop constraint if exists repro_pregnancies_status_check;
alter table public.repro_pregnancies
  add constraint repro_pregnancies_status_check
  check (status in ('in_foal', 'foal_watch', 'foaled', 'lost'));

notify pgrst, 'reload schema';
commit;
