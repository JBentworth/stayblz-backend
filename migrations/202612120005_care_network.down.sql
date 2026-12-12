-- Reverses 202612120005_care_network.sql. Run only when that migration is the one to remove.
-- The up file only adds columns and tables. This file drops those additions.
-- It does not touch columns or tables that existed before that migration.
begin;

delete from public.chat_alerts where kind = 'care';
delete from public.notification_kinds where kind = 'care';

drop table if exists public.registry_filing_files;
drop table if exists public.registry_filings;
drop table if exists public.registry_memberships;
drop table if exists public.care_record_files;
drop table if exists public.care_records;
drop table if exists public.care_activity;
drop table if exists public.ownership_transfers;
drop table if exists public.registry_evidence;
drop table if exists public.care_providers;
drop table if exists public.care_claims;

drop index if exists public.member_horses_owner_horse_idx;
alter table public.member_horses drop column if exists owner_horse_id;

drop index if exists public.owner_horses_one_registration;
alter table public.owner_horses
  drop column if exists registry_forward_token,
  drop column if exists breed_source,
  drop column if exists ownership_frozen,
  drop column if exists ownership_reviewed_at,
  drop column if exists ownership_reviewed_by,
  drop column if exists ownership_document_type,
  drop column if exists document_name,
  drop column if exists registration_number,
  drop column if exists registry,
  drop column if exists ownership_breed,
  drop column if exists ownership_status;

notify pgrst, 'reload schema';
commit;
