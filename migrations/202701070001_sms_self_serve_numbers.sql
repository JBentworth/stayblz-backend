-- Barn self-serve Telnyx texting numbers. Additive. Not applied by deploy.
-- A person applies this by hand after FEATURE_SMS_SELF_SERVE_NUMBERS is reviewed.
-- Existing stable_sms_numbers rows stay. Released numbers keep their history
-- and no longer occupy the active from_e164 unique slot.

begin;

alter table public.stable_sms_numbers
  add column if not exists source text not null default 'admin';

alter table public.stable_sms_numbers
  add column if not exists telnyx_order_id text;

alter table public.stable_sms_numbers
  add column if not exists monthly_fee_cents integer;

alter table public.stable_sms_numbers
  add column if not exists released_at timestamptz;

alter table public.stable_sms_numbers
  drop constraint if exists stable_sms_numbers_from_e164_key;

create unique index if not exists stable_sms_numbers_from_active
  on public.stable_sms_numbers (from_e164)
  where status = 'active';

create table if not exists public.sms_number_provision_locks (
  stable_id uuid primary key,
  account_id uuid not null,
  status text not null default 'ordering'
    check (status in ('ordering', 'ordered', 'failed')),
  area_code text,
  telnyx_order_id text,
  from_e164 text,
  telnyx_phone_number_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.sms_number_monthly_charges (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid not null,
  account_id uuid,
  from_e164 text not null,
  period_start date not null,
  billed_cents integer not null check (billed_cents >= 0),
  status text not null default 'recorded'
    check (status in ('recorded', 'stopped')),
  created_at timestamptz not null default now(),
  unique (stable_id, period_start)
);

create index if not exists sms_number_monthly_charges_stable
  on public.sms_number_monthly_charges (stable_id, period_start desc);

alter table public.sms_number_provision_locks enable row level security;
alter table public.sms_number_monthly_charges enable row level security;
revoke all on public.sms_number_provision_locks from public, anon, authenticated;
revoke all on public.sms_number_monthly_charges from public, anon, authenticated;
grant select, insert, update, delete on public.sms_number_provision_locks to service_role;
grant select, insert, update, delete on public.sms_number_monthly_charges to service_role;

notify pgrst, 'reload schema';
commit;
