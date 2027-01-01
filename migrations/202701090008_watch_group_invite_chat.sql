-- Watch group invite phone numbers and linked Stayblz Chat conversations.
-- Additive. Deploy does not apply this file. Apply only after the owner says yes.
begin;

alter table public.horse_watch_groups
  add column if not exists conversation_id uuid;

alter table public.horse_watch_group_invites
  add column if not exists phone text;

alter table public.horse_watch_group_invites
  drop constraint if exists horse_watch_group_invites_check;

alter table public.horse_watch_group_invites
  add constraint horse_watch_group_invites_contact_check
  check (email is not null or user_id is not null or phone is not null);

alter table public.horse_watch_group_invites
  drop constraint if exists horse_watch_group_invites_phone_check;

alter table public.horse_watch_group_invites
  add constraint horse_watch_group_invites_phone_check
  check (phone is null or char_length(phone) between 8 and 20);

create index if not exists horse_watch_groups_conversation_idx
  on public.horse_watch_groups (conversation_id)
  where conversation_id is not null;

notify pgrst, 'reload schema';
commit;
