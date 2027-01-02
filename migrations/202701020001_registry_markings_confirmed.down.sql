-- Restores the previous markings_status check from before 202701020001.
-- Fails if any filing already has markings_status = 'confirmed'.
-- Apply only after this API no longer writes confirmed, and only with approval.

alter table public.registry_filings drop constraint if exists registry_filings_markings_status_check;
alter table public.registry_filings
  add constraint registry_filings_markings_status_check
  check (markings_status is null or markings_status = 'needs_owner_confirmation');
