-- NOT applied to production. Apply after 202612280004_claim_game_value.sql and 202612280003_stayblz_ai.sql.
-- Safe to re-run.
--
-- A stored name key so a horse profile reads the saved Claim Game value instead of
-- rebuilding it. Stayblz AI can meter a claiming-value draft.

begin;

do $$
begin
  if to_regclass('public.claim_game_value_entries') is not null
     and not exists (
       select 1 from information_schema.columns
       where table_schema = 'public' and table_name = 'claim_game_value_entries' and column_name = 'name_key'
     ) then
    alter table public.claim_game_value_entries
      add column name_key text generated always as (
        btrim(regexp_replace(regexp_replace(lower(btrim(horse_name)), '[^a-z0-9]+', ' ', 'g'), ' +', ' ', 'g'))
      ) stored;
  end if;
end $$;

create index if not exists claim_game_value_entries_name_key
  on public.claim_game_value_entries (name_key, race_date desc);

do $$
declare
  cons name;
begin
  if to_regclass('public.stayblz_ai_usage_logs') is null then
    return;
  end if;
  select conname into cons
  from pg_constraint
  where conrelid = 'public.stayblz_ai_usage_logs'::regclass
    and contype = 'c'
    and pg_get_constraintdef(oid) ilike '%barn_copilot%';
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
        'barn_copilot', 'sale_hip_analyze', 'stallion_match', 'race_briefing',
        'invoice_draft', 'listing_writer', 'claiming_value'
      ));
  end if;
end $$;

notify pgrst, 'reload schema';
commit;
