-- Stayblz care network, phase 1 (no money). Apply after 202612120003_all_posts_shareable.sql.
-- 202612120004 is reserved for billing_dispute_transfers. Not applied until Jason approves it.
--
-- Stayblz does not establish legal ownership. registry_documented is set only from a
-- Jockey Club or AQHA evidence row (an automatic match, or staff review as the fallback).
-- A transfer still needs both parties and a 72-hour hold. No email or SMS is sent from here.
-- RLS on, no browser grants, service role only.
begin;

alter table public.owner_horses
  add column if not exists ownership_status text not null default 'unverified'
    check (ownership_status in ('unverified', 'claim_pending', 'held', 'registry_documented', 'rejected')),
  add column if not exists ownership_breed text
    check (ownership_breed is null or ownership_breed in ('thoroughbred', 'quarter_horse')),
  add column if not exists registry text not null default ''
    check (registry in ('', 'JC', 'AQHA')),
  add column if not exists registration_number text not null default '' check (char_length(registration_number) <= 40),
  add column if not exists document_name text not null default '' check (char_length(document_name) <= 120),
  add column if not exists ownership_document_type text
    check (ownership_document_type is null or ownership_document_type in ('registration', 'jc_transfer', 'aqha_transfer', 'ownership_confirmation')),
  add column if not exists ownership_reviewed_by uuid references public.accounts(id) on delete set null,
  add column if not exists ownership_reviewed_at timestamptz,
  add column if not exists ownership_frozen boolean not null default false,
  add column if not exists breed_source text not null default 'owner_entered'
    check (breed_source in ('owner_entered', 'registry_confirmed')),
  add column if not exists registry_forward_token text unique
    check (registry_forward_token is null or registry_forward_token ~ '^[0-9a-f]{32}$');
create unique index if not exists owner_horses_one_registration
  on public.owner_horses (registry, lower(registration_number))
  where registration_number <> ''
    and (ownership_status = 'registry_documented' or breed_source = 'registry_confirmed');

alter table public.member_horses
  add column if not exists owner_horse_id uuid references public.owner_horses(id) on delete set null;
create index if not exists member_horses_owner_horse_idx on public.member_horses (owner_horse_id) where owner_horse_id is not null;

-- ---------- Claims ----------
create table if not exists public.care_claims (
  id uuid primary key default gen_random_uuid(),
  horse_id uuid not null references public.owner_horses(id) on delete cascade,
  claimant_id uuid not null references public.accounts(id) on delete cascade,
  status text not null default 'claim_pending'
    check (status in ('claim_pending', 'held', 'registry_documented', 'rejected')),
  evidence text not null check (evidence in ('registration', 'jc_transfer', 'aqha_transfer', 'bill_of_sale', 'transfer')),
  document_type text
    check (document_type is null or document_type in ('registration', 'jc_transfer', 'aqha_transfer', 'ownership_confirmation')),
  registry text not null default '' check (registry in ('', 'JC', 'AQHA')),
  registration_number text not null default '' check (char_length(registration_number) <= 40),
  document_name text not null default '' check (char_length(document_name) <= 120),
  breed text not null check (breed in ('thoroughbred', 'quarter_horse')),
  match_key text not null check (char_length(match_key) between 3 and 200),
  file_path text,
  file_name text,
  file_type text,
  file_size int,
  transfer_from uuid references public.accounts(id) on delete set null,
  decision_note text not null default '' check (char_length(decision_note) <= 500),
  decided_by uuid references public.accounts(id) on delete set null,
  decided_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists care_claims_horse_idx on public.care_claims (horse_id, created_at desc);
create index if not exists care_claims_match_idx on public.care_claims (match_key, status);
create index if not exists care_claims_queue_idx on public.care_claims (status, created_at desc);

-- ---------- Registry evidence (the only way a horse becomes registry_documented) ----------
create table if not exists public.registry_evidence (
  id uuid primary key default gen_random_uuid(),
  owner_horse_id uuid references public.owner_horses(id) on delete set null,
  claim_id uuid references public.care_claims(id) on delete set null,
  transfer_id uuid,
  registry text not null check (registry in ('JC', 'AQHA')),
  registration_number text not null check (char_length(registration_number) between 1 and 40),
  owner_name_on_record text not null check (char_length(owner_name_on_record) between 1 and 120),
  event text not null check (event in ('registration', 'transfer', 'ownership_confirmation')),
  source text not null check (source in ('staff_review', 'registry_email', 'registry_feed', 'certificate_upload')),
  needs_review boolean not null default false,
  owner_mismatch boolean not null default false,
  auth_strength text not null default 'unverified' check (auth_strength in ('strong', 'unverified')),
  raw_reference text not null default '' check (char_length(raw_reference) <= 200),
  parsed jsonb not null default '{}',
  match_confidence numeric not null default 0 check (match_confidence >= 0 and match_confidence <= 1),
  matched_at timestamptz,
  reviewer uuid references public.accounts(id) on delete set null,
  created_at timestamptz not null default now()
);
create index if not exists registry_evidence_horse_idx on public.registry_evidence (owner_horse_id, created_at desc);
create index if not exists registry_evidence_queue_idx on public.registry_evidence (created_at desc) where matched_at is null;

-- ---------- Who a horse was sent to ----------
create table if not exists public.care_providers (
  id uuid primary key default gen_random_uuid(),
  horse_id uuid not null references public.owner_horses(id) on delete cascade,
  provider_type text not null check (provider_type in ('trainer', 'vet', 'farrier')),
  account_id uuid references public.accounts(id) on delete set null,
  invite_email text not null default '' check (char_length(invite_email) <= 254),
  invite_phone text not null default '' check (char_length(invite_phone) <= 40),
  access text not null check (access in ('view', 'edit_records', 'edit_records_and_bill')),
  paper_ids uuid[] not null default '{}',
  default_payer text not null default 'owner' check (default_payer in ('owner', 'trainer')),
  status text not null default 'pending' check (status in ('pending', 'active', 'ended', 'declined')),
  token_hash text unique,
  token_expires timestamptz,
  member_horse_id uuid references public.member_horses(id) on delete set null,
  stable_id uuid references public.member_stables(id) on delete set null,
  last_record_at timestamptz,
  accepted_at timestamptz,
  ended_at timestamptz,
  ended_by uuid references public.accounts(id) on delete set null,
  created_by uuid not null references public.accounts(id) on delete cascade,
  created_at timestamptz not null default now()
);
create index if not exists care_providers_horse_idx on public.care_providers (horse_id, status);
create index if not exists care_providers_account_idx on public.care_providers (account_id, status);
create unique index if not exists care_providers_one_open
  on public.care_providers (horse_id, account_id)
  where account_id is not null and status in ('pending', 'active');

-- ---------- Records stay with the horse ----------
create table if not exists public.care_records (
  id uuid primary key default gen_random_uuid(),
  horse_id uuid not null references public.owner_horses(id) on delete cascade,
  provider_id uuid references public.care_providers(id) on delete set null,
  author_id uuid not null references public.accounts(id) on delete cascade,
  kind text not null check (kind in ('exam', 'procedure', 'xray', 'vaccine', 'coggins', 'health', 'shoeing')),
  record_on date not null,
  notes text not null default '' check (char_length(notes) <= 4000),
  expires_on date,
  shoe_type text not null default '' check (char_length(shoe_type) <= 80),
  front text not null default '' check (char_length(front) <= 80),
  hind text not null default '' check (char_length(hind) <= 80),
  next_due date,
  created_at timestamptz not null default now()
);
create index if not exists care_records_horse_idx on public.care_records (horse_id, record_on desc, id desc);

create table if not exists public.care_record_files (
  id uuid primary key default gen_random_uuid(),
  record_id uuid not null references public.care_records(id) on delete cascade,
  horse_id uuid not null references public.owner_horses(id) on delete cascade,
  path text not null unique,
  file_name text not null,
  content_type text not null,
  size_bytes int not null check (size_bytes > 0),
  created_at timestamptz not null default now()
);
create index if not exists care_record_files_record_idx on public.care_record_files (record_id);

-- ---------- Ownership transfers (both parties, then a 72-hour hold) ----------
create table if not exists public.ownership_transfers (
  id uuid primary key default gen_random_uuid(),
  horse_id uuid not null references public.owner_horses(id) on delete cascade,
  seller_id uuid not null references public.accounts(id) on delete cascade,
  buyer_id uuid not null references public.accounts(id) on delete cascade,
  status text not null check (status in (
    'buyer_requested', 'owner_started', 'both_confirmed', 'staff_approved', 'disputed', 'completed', 'rejected', 'cancelled'
  )),
  document_type text
    check (document_type is null or document_type in ('registration', 'jc_transfer', 'aqha_transfer')),
  registry text not null default '' check (registry in ('', 'JC', 'AQHA')),
  registration_number text not null default '' check (char_length(registration_number) <= 40),
  document_name text not null default '' check (char_length(document_name) <= 120),
  file_path text,
  file_name text,
  file_type text,
  file_size int,
  seller_confirmed_at timestamptz,
  buyer_confirmed_at timestamptz,
  approved_by uuid references public.accounts(id) on delete set null,
  approved_at timestamptz,
  hold_until timestamptz,
  disputed_by uuid references public.accounts(id) on delete set null,
  disputed_at timestamptz,
  dispute_note text not null default '' check (char_length(dispute_note) <= 500),
  completed_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists ownership_transfers_horse_idx on public.ownership_transfers (horse_id, created_at desc);
create index if not exists ownership_transfers_queue_idx on public.ownership_transfers (status, created_at desc);
create unique index if not exists ownership_transfers_one_open
  on public.ownership_transfers (horse_id)
  where status in ('buyer_requested', 'owner_started', 'both_confirmed', 'staff_approved', 'disputed');

alter table public.registry_evidence
  drop constraint if exists registry_evidence_transfer_id_fkey;
alter table public.registry_evidence
  add constraint registry_evidence_transfer_id_fkey
  foreign key (transfer_id) references public.ownership_transfers(id) on delete set null;

-- ---------- Registry filings the owner prepares. Stayblz does not send them. ----------
create table if not exists public.registry_filings (
  id uuid primary key default gen_random_uuid(),
  owner_horse_id uuid not null references public.owner_horses(id) on delete cascade,
  created_by uuid not null references public.accounts(id) on delete cascade,
  registry text not null check (registry in ('JC', 'AQHA')),
  document_type text not null check (char_length(document_type) between 1 and 80),
  status text not null default 'draft'
    check (status in ('draft', 'ready_to_sign', 'submitted', 'confirmed', 'rejected')),
  prefill jsonb not null default '{}',
  submitted_via text check (submitted_via is null or submitted_via in ('portal', 'mail', 'email')),
  submitted_at timestamptz,
  evidence_id uuid references public.registry_evidence(id) on delete set null,
  markings jsonb,
  markings_status text check (markings_status is null or markings_status = 'needs_owner_confirmation'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists registry_filings_horse_idx on public.registry_filings (owner_horse_id, created_at desc);

create table if not exists public.registry_filing_files (
  id uuid primary key default gen_random_uuid(),
  filing_id uuid not null references public.registry_filings(id) on delete cascade,
  horse_id uuid not null references public.owner_horses(id) on delete cascade,
  path text not null unique,
  file_name text not null,
  content_type text not null,
  size_bytes int not null check (size_bytes > 0),
  angle text check (angle is null or angle in ('front', 'rear', 'left', 'right', 'three_quarter')),
  check_ok boolean,
  check_issues text[] not null default '{}',
  check_skipped boolean not null default false,
  created_at timestamptz not null default now()
);
create index if not exists registry_filing_files_filing_idx on public.registry_filing_files (filing_id);

-- ---------- Registry memberships the owner keeps. Stayblz does not pay the registry. ----------
create table if not exists public.registry_memberships (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts(id) on delete cascade,
  registry text not null check (registry in ('JC', 'AQHA')),
  member_id text not null check (char_length(member_id) between 1 and 40),
  expires_on date,
  term text not null check (term in ('12-month', '36-month', 'life', 'other')),
  reminded_30_on date,
  reminded_7_on date,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (account_id, registry),
  check (term = 'life' or expires_on is not null)
);
create index if not exists registry_memberships_expiry_idx on public.registry_memberships (expires_on) where term <> 'life';

-- ---------- Who did what (append-only) ----------
create table if not exists public.care_activity (
  id uuid primary key default gen_random_uuid(),
  horse_id uuid not null references public.owner_horses(id) on delete cascade,
  actor_id uuid references public.accounts(id) on delete set null,
  action text not null check (char_length(action) between 1 and 40),
  summary text not null default '' check (char_length(summary) <= 300),
  created_at timestamptz not null default now()
);
create index if not exists care_activity_horse_idx on public.care_activity (horse_id, created_at desc);

insert into public.notification_kinds (kind, category, legacy) values ('care', 'horses', false)
on conflict (kind) do update set category = excluded.category;

do $$ declare t text; begin
  foreach t in array array[
    'care_claims', 'care_providers', 'care_records', 'care_record_files', 'care_activity',
    'ownership_transfers', 'registry_evidence', 'registry_filings', 'registry_filing_files', 'registry_memberships'
  ] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
  end loop;
end $$;

notify pgrst, 'reload schema';
commit;
