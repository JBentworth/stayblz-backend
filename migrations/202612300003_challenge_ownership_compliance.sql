-- Supreme Q Racing Challenge: ownership verification and nationwide compliance.
-- Additive. Deploy does not apply this file. Safe to re-run.
-- Rollback: migrations/202612300003_challenge_ownership_compliance.down.sql
-- Payments stay in Stripe test mode. Live keys are refused in the API.

begin;

alter table public.challenge_config
  add column if not exists excluded_states text[] not null default '{}'::text[],
  add column if not exists active_rules_version text not null default '2026-v1';

alter table public.challenge_config
  drop constraint if exists challenge_config_active_rules_version_check;
alter table public.challenge_config
  add constraint challenge_config_active_rules_version_check
  check (char_length(btrim(active_rules_version)) between 1 and 64);

alter table public.challenge_nominations
  add column if not exists rules_version text
    check (rules_version is null or char_length(btrim(rules_version)) between 1 and 64),
  add column if not exists rules_accepted_at timestamptz,
  add column if not exists participant_state text
    check (participant_state is null or participant_state ~ '^[A-Z]{2}$');

create table if not exists public.challenge_ownership_verifications (
  id uuid primary key default gen_random_uuid(),
  claimant_user_id uuid not null references public.accounts(id) on delete cascade,
  horse_id uuid references public.owner_horses(id) on delete cascade,
  stallion_slot_id uuid references public.challenge_stallion_slots(id) on delete set null,
  role text not null check (role in ('owner', 'stallion_owner', 'stallion_farm', 'breeder', 'trainer', 'jockey')),
  proof_document_type text not null check (proof_document_type in (
    'aqha_registration',
    'jockey_club_registration',
    'transfer_papers',
    'stallion_farm_agreement',
    'trainer_license',
    'jockey_license'
  )),
  document_reference text not null check (char_length(btrim(document_reference)) between 1 and 500),
  legal_entity_name text check (legal_entity_name is null or char_length(btrim(legal_entity_name)) between 1 and 255),
  race_record_match_status text not null default 'unmatched'
    check (race_record_match_status in ('unmatched', 'matched', 'mismatch')),
  verification_status text not null default 'pending_verification'
    check (verification_status in ('pending_verification', 'verified', 'rejected')),
  reviewer_id uuid references public.accounts(id) on delete set null,
  reviewed_at timestamptz,
  review_notes text check (review_notes is null or char_length(review_notes) <= 4000),
  audit_trail jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (jsonb_typeof(audit_trail) = 'array'),
  check (horse_id is not null or stallion_slot_id is not null)
);

create index if not exists challenge_ownership_verifications_claimant
  on public.challenge_ownership_verifications (claimant_user_id, created_at desc);
create index if not exists challenge_ownership_verifications_status
  on public.challenge_ownership_verifications (verification_status, created_at);
create index if not exists challenge_ownership_verifications_horse
  on public.challenge_ownership_verifications (horse_id, role, claimant_user_id);
create index if not exists challenge_ownership_verifications_stallion
  on public.challenge_ownership_verifications (stallion_slot_id, role, claimant_user_id);

alter table public.challenge_disbursements
  drop constraint if exists challenge_disbursements_status_check;
alter table public.challenge_disbursements
  add constraint challenge_disbursements_status_check
  check (status in ('dry_run', 'pending', 'sent', 'skipped', 'pending_verification'));

alter table public.challenge_ownership_verifications enable row level security;

revoke all on public.challenge_ownership_verifications from public, anon, authenticated;
grant select, insert, update, delete on public.challenge_ownership_verifications to service_role;

notify pgrst, 'reload schema';
commit;
