-- Reverses 202612120006_registry_document_center.sql. Does not touch owner_horse_papers or earlier tables.
begin;
drop table if exists public.horse_documents;
drop table if exists public.registry_document_filings;
notify pgrst, 'reload schema';
commit;
