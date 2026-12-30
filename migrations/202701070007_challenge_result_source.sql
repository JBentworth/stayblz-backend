-- Records which results source scored each Challenge start, and each source's sync outcome.
-- Additive. Deploy does not apply this file. Safe to re-run.
-- Pair: migrations/202701070007_challenge_result_source.down.sql

begin;

alter table public.challenge_race_results
  add column if not exists result_source text;

alter table public.challenge_race_results
  drop constraint if exists challenge_race_results_result_source_check;

alter table public.challenge_race_results
  add constraint challenge_race_results_result_source_check
  check (result_source is null or result_source in ('stayblz', 'racing_api', 'equibase', 'fixture'));

alter table public.challenge_sync_runs
  add column if not exists status text not null default 'ok';

alter table public.challenge_sync_runs
  add column if not exists detail text;

alter table public.challenge_sync_runs
  drop constraint if exists challenge_sync_runs_status_check;

alter table public.challenge_sync_runs
  add constraint challenge_sync_runs_status_check
  check (status in ('ok', 'skipped', 'failed'));

notify pgrst, 'reload schema';
commit;
