begin;

drop index if exists public.virtual_horse_entries_horse_kind;
drop index if exists public.member_conversations_member_ids;
drop index if exists public.member_horses_stable_created;

commit;
