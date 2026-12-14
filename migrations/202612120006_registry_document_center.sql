-- Registry Document Center. Apply after 202612120005_care_network.sql.
-- Stayblz stores the owner's copy and the status they mark. It does not send the form to a registry.
-- Not applied until Jason approves it.
begin;

create table if not exists public.registry_document_filings (
  id uuid primary key default gen_random_uuid(),
  horse_id uuid not null references public.owner_horses(id) on delete cascade,
  document_key text not null check (char_length(document_key) between 1 and 80),
  status text not null default 'draft'
    check (status in ('draft', 'downloaded', 'signed_uploaded', 'submitted', 'accepted', 'returned')),
  method text check (method is null or method in ('online', 'mail', 'fax', 'email')),
  submitted_on date,
  tracking_number text not null default '' check (char_length(tracking_number) <= 80),
  updated_by uuid references public.accounts(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (horse_id, document_key)
);
create index if not exists registry_document_filings_horse_idx on public.registry_document_filings (horse_id, updated_at desc);

-- Other papers the owner keeps with the horse. Private. Files are streamed by the API, never published.
create table if not exists public.horse_documents (
  id uuid primary key default gen_random_uuid(),
  horse_id uuid not null references public.owner_horses(id) on delete cascade,
  uploaded_by uuid references public.accounts(id) on delete set null,
  doc_type text not null check (doc_type in (
    'registration_certificate', 'coggins', 'health_certificate', 'vet_record', 'bill_of_sale', 'lease', 'insurance', 'other'
  )),
  title text not null check (char_length(title) between 1 and 120),
  document_on date,
  expires_on date,
  notes text not null default '' check (char_length(notes) <= 1000),
  visibility text not null default 'owner' check (visibility in ('owner', 'care')),
  file_path text not null unique,
  file_name text not null check (char_length(file_name) between 1 and 120),
  file_type text not null check (file_type in ('image/jpeg', 'image/png', 'image/heic', 'image/heif', 'application/pdf')),
  file_size int not null check (file_size > 0 and file_size <= 20971520),
  deleted_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint horse_documents_dates check (expires_on is null or document_on is null or expires_on >= document_on)
);
create index if not exists horse_documents_horse_idx on public.horse_documents (horse_id, created_at desc) where deleted_at is null;

alter table public.registry_document_filings enable row level security;
alter table public.horse_documents enable row level security;
revoke all on public.registry_document_filings, public.horse_documents from public, anon, authenticated;
grant select, insert, update, delete on public.registry_document_filings, public.horse_documents to service_role;

notify pgrst, 'reload schema';
commit;
