-- Undoes 202701080007_foaling_feedback.sql. Does not delete alerts already saved.
begin;

alter table public.repro_foaling_records drop column if exists auto_billed_at;

drop index if exists public.formfav_horse_profiles_sire_lower;
drop index if exists public.formfav_horse_profiles_dam_lower;
drop index if exists public.formfav_entries_sire_lower;
drop index if exists public.formfav_entries_dam_lower;

delete from public.notification_kinds where kind = 'foal_race';

commit;
