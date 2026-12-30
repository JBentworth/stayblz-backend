-- Drops Challenge result-source columns. Apply only after this API is no longer deployed.

begin;

alter table public.challenge_sync_runs
  drop constraint if exists challenge_sync_runs_status_check;

alter table public.challenge_sync_runs
  drop column if exists detail;

alter table public.challenge_sync_runs
  drop column if exists status;

alter table public.challenge_race_results
  drop constraint if exists challenge_race_results_result_source_check;

alter table public.challenge_race_results
  drop column if exists result_source;

notify pgrst, 'reload schema';
commit;
