-- Supreme Q Racing Challenge admin console audit log.
-- Additive. Deploy does not apply this file. Safe to re-run.
-- Rollback: migrations/202701070008_challenge_admin_audit_log.down.sql
-- RLS stays on. Browser roles stay revoked. service_role only.
-- Does not add breed columns to ledger or slots; those stay on PR #521.

begin;

create table if not exists public.challenge_admin_audit_log (
  id uuid primary key default gen_random_uuid(),
  actor_user_id uuid references public.accounts(id) on delete set null,
  action text not null check (char_length(btrim(action)) between 1 and 80),
  entity_type text not null check (char_length(btrim(entity_type)) between 1 and 80),
  entity_id text check (entity_id is null or char_length(btrim(entity_id)) between 1 and 128),
  breed text check (breed is null or breed in ('QH', 'TB')),
  before_json jsonb,
  after_json jsonb,
  created_at timestamptz not null default now(),
  check (before_json is null or jsonb_typeof(before_json) in ('object', 'array')),
  check (after_json is null or jsonb_typeof(after_json) in ('object', 'array'))
);

create index if not exists challenge_admin_audit_log_created
  on public.challenge_admin_audit_log (created_at desc);
create index if not exists challenge_admin_audit_log_actor
  on public.challenge_admin_audit_log (actor_user_id, created_at desc);
create index if not exists challenge_admin_audit_log_action
  on public.challenge_admin_audit_log (action, created_at desc);
create index if not exists challenge_admin_audit_log_breed
  on public.challenge_admin_audit_log (breed, created_at desc);

alter table public.challenge_admin_audit_log enable row level security;

revoke all on public.challenge_admin_audit_log from public, anon, authenticated;
grant select, insert, update, delete on public.challenge_admin_audit_log to service_role;

notify pgrst, 'reload schema';
commit;
