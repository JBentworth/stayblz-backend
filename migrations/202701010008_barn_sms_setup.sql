-- Barn texting setup, 10DLC status, and client opt-in. Additive.
-- Deploy does not apply this. The API stays safe if these objects are not there yet:
-- number setup answers 503 schema_pending, and barn texts are refused until consent can be stored.

alter table public.stable_sms_numbers
  add column if not exists provision_source text,
  add column if not exists campaign_id text,
  add column if not exists campaign_status text,
  add column if not exists assigned_by uuid;

create table if not exists public.sms_number_purchases (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid not null,
  account_id uuid,
  phone_e164 text,
  telnyx_order_id text,
  status text not null check (status in ('pending', 'completed', 'failed')),
  error_message text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists sms_number_purchases_pending_stable
  on public.sms_number_purchases (stable_id)
  where status = 'pending';

create index if not exists sms_number_purchases_created
  on public.sms_number_purchases (created_at desc);

create table if not exists public.barn_sms_consents (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid not null,
  client_id uuid,
  phone_e164 text not null,
  consent_text text not null,
  accepted_at timestamptz not null default now(),
  source text not null default 'public_opt_in',
  revoked_at timestamptz
);

create unique index if not exists barn_sms_consents_active
  on public.barn_sms_consents (stable_id, phone_e164)
  where revoked_at is null;

create table if not exists public.barn_sms_opt_in_links (
  token text primary key,
  stable_id uuid not null,
  client_id uuid,
  created_at timestamptz not null default now()
);

alter table public.sms_number_purchases enable row level security;
alter table public.barn_sms_consents enable row level security;
alter table public.barn_sms_opt_in_links enable row level security;
revoke all on public.sms_number_purchases from public, anon, authenticated;
revoke all on public.barn_sms_consents from public, anon, authenticated;
revoke all on public.barn_sms_opt_in_links from public, anon, authenticated;
grant select, insert, update, delete on public.sms_number_purchases to service_role;
grant select, insert, update, delete on public.barn_sms_consents to service_role;
grant select, insert, update, delete on public.barn_sms_opt_in_links to service_role;

alter table public.stable_sms_numbers drop constraint if exists stable_sms_numbers_from_e164_key;
create unique index if not exists stable_sms_numbers_active_phone
  on public.stable_sms_numbers (from_e164)
  where status = 'active';
