-- LOCAL until a release is approved. Apply after 202612310002_chunk4_read_speed.sql.
-- Additive read indexes for Barn Office inventory, team chats, and Virtual Stayblz lists.
-- Safe to re-run. Removes no data.

begin;

create index if not exists member_horses_stable_created
  on public.member_horses (stable_id, created_at);

create index if not exists member_conversations_member_ids
  on public.member_conversations using gin (member_ids);

create index if not exists virtual_horse_entries_horse_kind
  on public.virtual_horse_entries (virtual_horse_id, kind);

commit;
