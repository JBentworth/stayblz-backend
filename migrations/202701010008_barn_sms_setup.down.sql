drop table if exists public.barn_sms_opt_in_links;
drop index if exists public.barn_sms_consents_active;
drop table if exists public.barn_sms_consents;
drop index if exists public.sms_number_purchases_created;
drop index if exists public.sms_number_purchases_pending_stable;
drop table if exists public.sms_number_purchases;

alter table public.stable_sms_numbers
  drop column if exists assigned_by,
  drop column if exists campaign_status,
  drop column if exists campaign_id,
  drop column if exists provision_source;
