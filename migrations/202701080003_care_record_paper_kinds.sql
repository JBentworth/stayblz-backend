-- Additive paper kinds on care records, so owner papers use the same Records storage.
-- Existing kinds stay valid. Down restores the previous check only when no paper rows remain.

begin;

alter table public.care_records drop constraint if exists care_records_kind_check;
alter table public.care_records
  add constraint care_records_kind_check
  check (kind in ('exam', 'procedure', 'xray', 'vaccine', 'coggins', 'health', 'shoeing', 'registration', 'bill_of_sale', 'other'));

commit;
