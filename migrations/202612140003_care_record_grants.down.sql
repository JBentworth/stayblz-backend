-- Drops only the record list added for care grants. Papers, records, and providers stay.
alter table public.care_providers drop column if exists record_ids;

notify pgrst, 'reload schema';
