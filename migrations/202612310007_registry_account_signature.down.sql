-- Reverses 202612310007_registry_account_signature.sql. Does not drop filings or horse papers.
begin;
alter table public.registry_document_filings drop column if exists paper_id;
alter table public.registry_document_filings drop column if exists papers_received_at;
alter table public.registry_document_filings drop column if exists emailed_to;
alter table public.registry_document_filings drop column if exists emailed_at;
drop table if exists public.account_registry_signatures;
notify pgrst, 'reload schema';
commit;
