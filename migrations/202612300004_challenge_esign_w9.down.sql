-- Drops the native e-sign and W-9 tables added by 202612300004.
-- Restores the previous 60-stallion default and disbursement statuses.
-- Apply only after this API is no longer deployed, and only with approval.

begin;

update public.challenge_disbursements
  set status = 'pending_verification'
  where status = 'pending_tax_form';

alter table public.challenge_disbursements
  drop constraint if exists challenge_disbursements_status_check;
alter table public.challenge_disbursements
  add constraint challenge_disbursements_status_check
  check (status in ('dry_run', 'pending', 'sent', 'skipped', 'pending_verification'));

alter table public.challenge_disbursements
  drop column if exists hold_reason;

drop table if exists public.challenge_w9_submissions;
drop table if exists public.challenge_signatures;

update public.challenge_config
  set max_stallion_slots = 60,
      updated_at = now()
  where id = 1
    and max_stallion_slots = 50;

alter table public.challenge_config
  alter column max_stallion_slots set default 60;

notify pgrst, 'reload schema';
commit;
