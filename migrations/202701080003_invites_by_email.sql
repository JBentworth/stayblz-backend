-- LOCAL until a release is approved. Apply after 202611250001_horse_coowners.sql
-- and 202611030001_member_workspaces.sql. Safe to re-run; adds, never removes data.
--
-- Email and text invites for people who are not on Stayblz yet:
--   * horse_owner_invitations: a lead owner invites a co-owner by email, with an optional share.
--     The invitee accepts after signup or login with that verified email, or by opening the token.
--   * stable_invitations.phone: optional number stored now; texts wait for the pool sender.
--
-- RLS on, no browser grants; everything through the service role.
-- Deploy does not apply this file.

begin;

alter table public.stable_invitations
  add column if not exists phone text;

create table if not exists public.horse_owner_invitations (
  id uuid primary key default gen_random_uuid(),
  horse_id uuid not null references public.owner_horses(id) on delete cascade,
  email text not null check (length(email) between 3 and 254),
  phone text,
  share_bps integer check (share_bps is null or share_bps between 1 and 10000),
  invited_by uuid not null references public.accounts(id) on delete cascade,
  token_hash text not null unique,
  expires_at timestamptz not null default now() + interval '7 days',
  status text not null default 'pending' check (status in ('pending', 'accepted', 'cancelled')),
  created_at timestamptz not null default now(),
  accepted_at timestamptz,
  accepted_by uuid references public.accounts(id) on delete set null
);

create index if not exists horse_owner_invitations_horse_idx
  on public.horse_owner_invitations (horse_id, status, created_at desc);
create index if not exists horse_owner_invitations_email_idx
  on public.horse_owner_invitations (lower(email), status);
create unique index if not exists horse_owner_invitations_pending_email_idx
  on public.horse_owner_invitations (horse_id, lower(email))
  where status = 'pending';

alter table public.horse_owner_invitations enable row level security;
revoke all on public.horse_owner_invitations from public, anon, authenticated;
grant select, insert, update, delete on public.horse_owner_invitations to service_role;

notify pgrst, 'reload schema';
commit;
