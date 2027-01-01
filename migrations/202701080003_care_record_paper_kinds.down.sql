-- Reverses 202701080003_care_record_paper_kinds.sql.
-- Stops if any record already uses a paper kind, so those rows are not stranded.

begin;

do $$
begin
  if exists (
    select 1 from public.care_records
    where kind in ('registration', 'bill_of_sale', 'other')
  ) then
    raise exception 'Remove registration, bill of sale, and other care records before reversing this migration.';
  end if;
end $$;

alter table public.care_records drop constraint if exists care_records_kind_check;
alter table public.care_records
  add constraint care_records_kind_check
  check (kind in ('exam', 'procedure', 'xray', 'vaccine', 'coggins', 'health', 'shoeing'));

commit;
