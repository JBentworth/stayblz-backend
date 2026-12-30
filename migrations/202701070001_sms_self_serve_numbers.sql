-- Stayblz pool texting. Additive. Not applied by deploy.
-- Barns turn on a Texting add-on. Invoice and reminder texts go out from a
-- Stayblz-owned pool. A client talking to two barns never shares one pool number.
-- Existing stable_sms_numbers rows stay for a future dedicated-number upgrade.

begin;

create table if not exists public.sms_pool_numbers (
  id uuid primary key default gen_random_uuid(),
  from_e164 text not null unique,
  telnyx_phone_number_id text,
  messaging_profile_id text,
  status text not null default 'active'
    check (status in ('active', 'inactive')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.sms_pool_routes (
  id uuid primary key default gen_random_uuid(),
  client_phone_e164 text not null,
  stable_id uuid not null,
  pool_number_id uuid not null references public.sms_pool_numbers(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (client_phone_e164, stable_id),
  unique (client_phone_e164, pool_number_id)
);

create index if not exists sms_pool_routes_pool
  on public.sms_pool_routes (pool_number_id, client_phone_e164);

create table if not exists public.sms_pool_opt_outs (
  pool_number_id uuid not null references public.sms_pool_numbers(id) on delete cascade,
  phone_e164 text not null,
  opted_out boolean not null default true,
  updated_at timestamptz not null default now(),
  primary key (pool_number_id, phone_e164)
);

create table if not exists public.stable_sms_addons (
  stable_id uuid primary key,
  status text not null default 'active'
    check (status in ('active', 'inactive')),
  monthly_fee_cents integer not null default 500 check (monthly_fee_cents >= 0),
  enabled_at timestamptz,
  disabled_at timestamptz,
  updated_at timestamptz not null default now()
);

create table if not exists public.sms_number_monthly_charges (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid not null,
  account_id uuid,
  from_e164 text not null default 'pool',
  period_start date not null,
  billed_cents integer not null check (billed_cents >= 0),
  status text not null default 'recorded'
    check (status in ('recorded', 'stopped')),
  created_at timestamptz not null default now(),
  unique (stable_id, period_start)
);

create index if not exists sms_number_monthly_charges_stable
  on public.sms_number_monthly_charges (stable_id, period_start desc);

create index if not exists billing_clients_stable_phone
  on public.billing_clients (stable_id, phone)
  where phone <> '';

alter table public.sms_pool_numbers enable row level security;
alter table public.sms_pool_routes enable row level security;
alter table public.sms_pool_opt_outs enable row level security;
alter table public.stable_sms_addons enable row level security;
alter table public.sms_number_monthly_charges enable row level security;
revoke all on public.sms_pool_numbers from public, anon, authenticated;
revoke all on public.sms_pool_routes from public, anon, authenticated;
revoke all on public.sms_pool_opt_outs from public, anon, authenticated;
revoke all on public.stable_sms_addons from public, anon, authenticated;
revoke all on public.sms_number_monthly_charges from public, anon, authenticated;
grant select, insert, update, delete on public.sms_pool_numbers to service_role;
grant select, insert, update, delete on public.sms_pool_routes to service_role;
grant select, insert, update, delete on public.sms_pool_opt_outs to service_role;
grant select, insert, update, delete on public.stable_sms_addons to service_role;
grant select, insert, update, delete on public.sms_number_monthly_charges to service_role;

notify pgrst, 'reload schema';
commit;
