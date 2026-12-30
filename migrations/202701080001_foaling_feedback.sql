-- Foal race updates, recip foaling alerts, and automatic foaling charges.
-- NOT applied to production. Deploy does not apply this file. Apply only with Jason's approval
-- through Actions -> "Apply foaling feedback migration".
-- Additive only. Existing alerts, foaling records, and Barn Office charges keep working if this file is not applied.
begin;

insert into public.notification_kinds (kind, category, legacy)
values ('foal_race', 'racing', false)
on conflict (kind) do update set category = excluded.category, legacy = excluded.legacy;

create index if not exists formfav_entries_dam_lower
  on public.formfav_entries (lower(dam))
  where dam is not null and dam <> '';
create index if not exists formfav_entries_sire_lower
  on public.formfav_entries (lower(sire))
  where sire is not null and sire <> '';
create index if not exists formfav_horse_profiles_dam_lower
  on public.formfav_horse_profiles (lower(dam))
  where dam is not null and dam <> '';
create index if not exists formfav_horse_profiles_sire_lower
  on public.formfav_horse_profiles (lower(sire))
  where sire is not null and sire <> '';

alter table public.repro_foaling_records
  add column if not exists auto_billed_at timestamptz;

commit;
