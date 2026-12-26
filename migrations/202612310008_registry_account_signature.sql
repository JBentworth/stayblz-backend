-- Saved registry signature, filing email/papers timestamps. Apply after 202612310006_reproduction_hybrid.sql.
-- Named 202612310008 because 202612310007 is already used by the Challenge drawn-signature migration.
-- Additive and safe to re-run. Deploy does not apply this file.
-- The API keeps working if this file is not applied yet: signature routes answer schema_pending,
-- and filings still save without the new columns.
begin;

create table if not exists public.account_registry_signatures (
  account_id uuid primary key references public.accounts(id) on delete cascade,
  method text not null check (method in ('typed', 'drawn')),
  typed_name text not null default '' check (char_length(typed_name) <= 120),
  png_base64 text not null default '' check (char_length(png_base64) <= 2000000),
  updated_at timestamptz not null default now(),
  check (
    (method = 'typed' and char_length(btrim(typed_name)) between 1 and 120)
    or (method = 'drawn' and char_length(png_base64) between 32 and 2000000)
  )
);

alter table public.account_registry_signatures enable row level security;
revoke all on public.account_registry_signatures from public, anon, authenticated;
grant select, insert, update, delete on public.account_registry_signatures to service_role;

alter table public.registry_document_filings
  add column if not exists emailed_at timestamptz,
  add column if not exists emailed_to text not null default '' check (char_length(emailed_to) <= 254),
  add column if not exists papers_received_at timestamptz,
  add column if not exists paper_id uuid references public.owner_horse_papers(id) on delete set null;

notify pgrst, 'reload schema';
commit;
