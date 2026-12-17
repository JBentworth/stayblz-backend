-- Undo sale shortlist workbooks. Does not drop paid_feature_consents: another migration may own that table.
-- Deletes only this feature's consent rows.
begin;

drop table if exists public.sale_shortlist_items;
drop table if exists public.sale_shortlist_workbooks;
delete from public.paid_feature_consents where feature_key = 'sale_shortlist_workbook';

notify pgrst, 'reload schema';
commit;
