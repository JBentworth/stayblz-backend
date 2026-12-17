-- Undo sale shortlist workbooks. Does not drop paid_feature_consents: another migration may own that table.
-- Deletes only this feature's consent rows.
begin;

drop table if exists public.sale_shortlist_items;
drop table if exists public.sale_shortlist_workbooks;
delete from public.paid_feature_consents where feature_key = 'sale_shortlist_workbook';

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
  check (feature_key in ('sms', 'bank_link', 'ai_collections', 'postgrid_mail'));

alter table public.paid_feature_consents
  add constraint paid_feature_consents_billing_unit_check
  check (billing_unit in ('per_segment', 'monthly', 'per_piece'));

notify pgrst, 'reload schema';
commit;
