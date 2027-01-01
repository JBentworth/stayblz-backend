-- Removes watch group chat links and invite phone numbers.
-- Apply only after the matching API is no longer deployed.
begin;

drop index if exists public.horse_watch_groups_conversation_idx;

alter table public.horse_watch_group_invites
  drop constraint if exists horse_watch_group_invites_phone_check;

alter table public.horse_watch_group_invites
  drop constraint if exists horse_watch_group_invites_contact_check;

alter table public.horse_watch_group_invites
  drop column if exists phone;

alter table public.horse_watch_group_invites
  add constraint horse_watch_group_invites_check
  check (email is not null or user_id is not null);

alter table public.horse_watch_groups
  drop column if exists conversation_id;

notify pgrst, 'reload schema';
commit;
