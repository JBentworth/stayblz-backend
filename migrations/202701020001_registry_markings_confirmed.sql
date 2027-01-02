-- Owner confirmation of photo-drawn markings. Additive: the previous check only allowed needs_owner_confirmation.
alter table public.registry_filings drop constraint if exists registry_filings_markings_status_check;
alter table public.registry_filings
  add constraint registry_filings_markings_status_check
  check (markings_status is null or markings_status in ('needs_owner_confirmation', 'confirmed'));
