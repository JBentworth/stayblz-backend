-- Undo 202701080003. Drops horse_owner_invitations and the barn invite phone column.
-- Safe to re-run. Does not change owner_horse_members or existing barn invitations otherwise.

begin;

drop table if exists public.horse_owner_invitations;
alter table public.stable_invitations drop column if exists phone;

notify pgrst, 'reload schema';
commit;
