-- Drops only the Stage 3/4 Supreme Q tables and columns.
-- Apply only after this API is no longer deployed, and only with approval.

begin;

drop table if exists public.challenge_disbursements;
drop table if exists public.challenge_quarter_locks;
drop table if exists public.challenge_sync_runs;
drop table if exists public.challenge_connect_accounts;
drop table if exists public.challenge_esign_envelopes;
drop table if exists public.challenge_stripe_events;
drop table if exists public.challenge_payments;
drop table if exists public.challenge_slot_waitlist;

drop index if exists public.challenge_nominations_equibase;
alter table public.challenge_nominations
  drop column if exists equibase_horse_id,
  drop column if exists breeder_user_id,
  drop column if exists esign_envelope_id,
  drop column if exists esign_status;

alter table public.challenge_stallion_slots
  drop constraint if exists challenge_stallion_slots_status_check;
alter table public.challenge_stallion_slots
  add constraint challenge_stallion_slots_status_check
  check (status in ('active', 'grace_period', 'inactive'));

notify pgrst, 'reload schema';
commit;
