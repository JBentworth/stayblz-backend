-- Removes Barn Office assistant tables. Restores the previous paid_feature_consents key list.
-- Does not drop paid_feature_consents.

begin;

drop table if exists public.barn_assistant_messages;
drop table if exists public.barn_assistant_actions;
drop table if exists public.barn_assistant_audit;
drop table if exists public.barn_assistant_usage;
drop table if exists public.barn_assistant_threads;

delete from public.paid_feature_consents where feature_key = 'barn_assistant';

do $$
declare r record;
begin
  for r in
    select conname
    from pg_constraint
    where conrelid = 'public.paid_feature_consents'::regclass
      and contype = 'c'
      and pg_get_constraintdef(oid) ilike '%feature_key%'
  loop
    execute format('alter table public.paid_feature_consents drop constraint %I', r.conname);
  end loop;
end $$;

alter table public.paid_feature_consents
  add constraint paid_feature_consents_feature_key_check
  check (feature_key in (
    'sms', 'bank_link', 'ai_collections', 'postgrid_mail',
    'sale_shortlist_workbook', 'horse_web_lookup'
  ));

notify pgrst, 'reload schema';
commit;
