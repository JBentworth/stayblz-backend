-- Drops the Challenge / Virtual Stayblz / Team tasks read helpers from
-- 202612310004_challenge_racing_tasks_speed.sql. Shared name indexes stay,
-- because earlier migrations also created them.

begin;

drop function if exists public.team_task_board_counts();
drop function if exists public.virtual_horse_entry_counts_for(uuid[]);

drop index if exists public.challenge_quarterly_payouts_quarter_horse;
drop index if exists public.challenge_nominations_breeder;
drop index if exists public.challenge_stallion_slots_owner;
drop index if exists public.member_stables_owner;
drop index if exists public.team_tasks_updated;

notify pgrst, 'reload schema';
commit;
