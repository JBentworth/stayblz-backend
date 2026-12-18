-- Removes the horse-profile name key and the claiming-value Stayblz AI feature.
-- Apply only after this API is no longer deployed, and only with approval.
-- Deletes usage rows for claiming_value so the older feature check can be restored.
-- Does not delete claim entries, horses, consents, or other Stayblz AI runs.

begin;

drop index if exists public.claim_game_value_entries_name_key;
alter table if exists public.claim_game_value_entries drop column if exists name_key;

do $$
declare
  cons name;
begin
  if to_regclass('public.stayblz_ai_usage_logs') is null then
    return;
  end if;
  delete from public.stayblz_ai_usage_logs where feature = 'claiming_value';
  select conname into cons
  from pg_constraint
  where conrelid = 'public.stayblz_ai_usage_logs'::regclass
    and contype = 'c'
    and pg_get_constraintdef(oid) ilike '%claiming_value%';
  if cons is not null then
    execute format('alter table public.stayblz_ai_usage_logs drop constraint %I', cons);
  end if;
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.stayblz_ai_usage_logs'::regclass
      and conname = 'stayblz_ai_usage_logs_feature_check'
  ) then
    alter table public.stayblz_ai_usage_logs
      add constraint stayblz_ai_usage_logs_feature_check
      check (feature in (
        'barn_copilot', 'sale_hip_analyze', 'stallion_match', 'race_briefing', 'invoice_draft', 'listing_writer'
      ));
  end if;
end $$;

notify pgrst, 'reload schema';
commit;
