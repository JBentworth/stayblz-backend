-- Removes lookup charges added by the repair. Leaves paid_feature_consents in place.
-- Restores billing_unit values that existed before per_lookup, after dropping lookup consents.
begin;

drop table if exists public.horse_web_lookup_charges;
delete from public.paid_feature_consents where feature_key = 'horse_web_lookup';

do $$
declare r record;
begin
  for r in
    select conname
    from pg_constraint
    where conrelid = 'public.paid_feature_consents'::regclass
      and contype = 'c'
      and (
        pg_get_constraintdef(oid) ilike '%feature_key%'
        or pg_get_constraintdef(oid) ilike '%billing_unit%'
      )
  loop
    execute format('alter table public.paid_feature_consents drop constraint %I', r.conname);
  end loop;
end $$;

alter table public.paid_feature_consents
  add constraint paid_feature_consents_feature_key_check
  check (feature_key in ('sms', 'bank_link', 'ai_collections', 'postgrid_mail', 'sale_shortlist_workbook', 'horse_web_lookup', 'barn_assistant'));

alter table public.paid_feature_consents
  add constraint paid_feature_consents_billing_unit_check
  check (billing_unit in ('per_segment', 'monthly', 'per_piece', 'per sale workbook'));

notify pgrst, 'reload schema';
commit;
