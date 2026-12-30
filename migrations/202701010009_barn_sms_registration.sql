-- Per-barn 10DLC registration and Stayblz texting charges. Additive.
-- Deploy does not apply this. Until it runs, registration answers schema_pending and barn texts stay refused.

create table if not exists public.barn_sms_registrations (
  stable_id uuid primary key,
  account_id uuid not null,
  status text not null default 'draft',
  entity_type text not null default 'PRIVATE_PROFIT',
  legal_name text not null default '',
  display_name text not null default '',
  ein text,
  ein_last4 text,
  first_name text not null default '',
  last_name text not null default '',
  email text not null default '',
  phone text not null default '',
  mobile_phone text not null default '',
  street text not null default '',
  city text not null default '',
  state text not null default '',
  postal_code text not null default '',
  website text not null default '',
  brand_id text,
  campaign_id text,
  usecase text,
  rejection_reason text,
  setup_invoice_id uuid,
  setup_paid_at timestamptz,
  monthly_started_at timestamptz,
  next_bill_on date,
  last_monthly_invoice_id uuid,
  billing_status text not null default 'none',
  cancelled_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists barn_sms_registrations_bill
  on public.barn_sms_registrations (next_bill_on)
  where cancelled_at is null and billing_status in ('active', 'past_due');

alter table public.barn_sms_registrations enable row level security;
revoke all on public.barn_sms_registrations from public, anon, authenticated;
grant select, insert, update, delete on public.barn_sms_registrations to service_role;
