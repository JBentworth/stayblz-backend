-- Removes the care simple-share tables only. Does not touch horses, users, care_providers, claims, or records.
begin;
drop table if exists public.care_charges;
drop table if exists public.care_stay_events;
drop table if exists public.care_shares;
notify pgrst, 'reload schema';
commit;
