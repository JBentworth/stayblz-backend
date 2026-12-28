-- Drops only the ownership-verification table and compliance columns added by 202612300003.
-- Apply only after this API is no longer deployed, and only with approval.
-- Restores disbursement statuses used by 202612300002.

begin;

update public.challenge_disbursements
  set status = 'skipped'
  where status = 'pending_verification';

alter table public.challenge_disbursements
  drop constraint if exists challenge_disbursements_status_check;
alter table public.challenge_disbursements
  add constraint challenge_disbursements_status_check
  check (status in ('dry_run', 'pending', 'sent', 'skipped'));

drop table if exists public.challenge_ownership_verifications;

alter table public.challenge_nominations
  drop column if exists rules_version,
  drop column if exists rules_accepted_at,
  drop column if exists participant_state;

alter table public.challenge_config
  drop constraint if exists challenge_config_active_rules_version_check;
alter table public.challenge_config
  drop column if exists excluded_states,
  drop column if exists active_rules_version;

notify pgrst, 'reload schema';
commit;
