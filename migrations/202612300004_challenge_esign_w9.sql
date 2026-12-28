-- Supreme Q Racing Challenge: 50-stallion cap, native ESIGN/UETA signatures, and W-9 payout gate.
-- Additive. Deploy does not apply this file. Safe to re-run.
-- Rollback: migrations/202612300004_challenge_esign_w9.down.sql
-- Payments stay in Stripe test mode. Live keys are refused in the API.
-- Never store a full SSN or EIN. tin_last4 is four digits only.

begin;

alter table public.challenge_config
  alter column max_stallion_slots set default 50;

update public.challenge_config
  set max_stallion_slots = 50,
      updated_at = now()
  where id = 1
    and max_stallion_slots = 60;

create table if not exists public.challenge_signatures (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.accounts(id) on delete cascade,
  document_type text not null check (document_type in (
    'stallion_agreement',
    'nomination_rules',
    'w9_certification',
    'payout_terms'
  )),
  document_version text not null check (char_length(btrim(document_version)) between 1 and 64),
  document_hash text not null check (document_hash ~ '^[a-f0-9]{64}$'),
  signer_name text not null check (char_length(btrim(signer_name)) between 1 and 255),
  signer_email text not null check (char_length(btrim(signer_email)) between 3 and 254),
  signature_method text not null check (signature_method in ('typed', 'drawn')),
  signature_data text not null check (char_length(signature_data) between 1 and 65536),
  consent_accepted boolean not null check (consent_accepted = true),
  reference_id text check (reference_id is null or char_length(btrim(reference_id)) between 1 and 128),
  ip_address text check (ip_address is null or char_length(ip_address) <= 64),
  user_agent text check (user_agent is null or char_length(user_agent) <= 300),
  signed_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);

create index if not exists challenge_signatures_user
  on public.challenge_signatures (user_id, signed_at desc);
create index if not exists challenge_signatures_document
  on public.challenge_signatures (document_type, document_version);

create table if not exists public.challenge_w9_submissions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null unique references public.accounts(id) on delete cascade,
  legal_name text not null check (char_length(btrim(legal_name)) between 1 and 255),
  business_name text check (business_name is null or char_length(btrim(business_name)) between 1 and 255),
  tax_classification text not null check (tax_classification in (
    'individual',
    'c_corp',
    's_corp',
    'partnership',
    'trust_estate',
    'llc',
    'other'
  )),
  llc_tax_class text check (
    llc_tax_class is null
    or llc_tax_class in ('c_corp', 's_corp', 'partnership')
  ),
  address_line1 text not null check (char_length(btrim(address_line1)) between 1 and 255),
  city text not null check (char_length(btrim(city)) between 1 and 128),
  state text not null check (state ~ '^[A-Z]{2}$'),
  postal_code text not null check (postal_code ~ '^[0-9]{5}(-[0-9]{4})?$'),
  tin_type text not null check (tin_type in ('ssn', 'ein')),
  tin_last4 text not null check (tin_last4 ~ '^[0-9]{4}$'),
  document_url text check (document_url is null or char_length(btrim(document_url)) between 8 and 2000),
  signature_id uuid not null references public.challenge_signatures(id) on delete restrict,
  status text not null default 'submitted' check (status in ('submitted', 'verified', 'rejected')),
  review_notes text check (review_notes is null or char_length(review_notes) <= 4000),
  reviewed_by uuid references public.accounts(id) on delete set null,
  reviewed_at timestamptz,
  submitted_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (tax_classification <> 'llc' or llc_tax_class is not null)
);

create index if not exists challenge_w9_submissions_status
  on public.challenge_w9_submissions (status, submitted_at desc);

alter table public.challenge_disbursements
  add column if not exists hold_reason text
    check (hold_reason is null or char_length(hold_reason) <= 500);

alter table public.challenge_disbursements
  drop constraint if exists challenge_disbursements_status_check;
alter table public.challenge_disbursements
  add constraint challenge_disbursements_status_check
  check (status in ('dry_run', 'pending', 'sent', 'skipped', 'pending_verification', 'pending_tax_form'));

alter table public.challenge_signatures enable row level security;
alter table public.challenge_w9_submissions enable row level security;

revoke all on public.challenge_signatures, public.challenge_w9_submissions from public, anon, authenticated;
grant select, insert, update, delete on public.challenge_signatures, public.challenge_w9_submissions to service_role;

notify pgrst, 'reload schema';
commit;
