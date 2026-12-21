-- Member mobile numbers, Stayblz alert texts, and the Stayblz sending number.
-- Additive. Not applied by deploy. Barn texting tables stay as they are.
-- A Stayblz sending number is assigned by staff. This file does not insert a phone number.

begin;

create table if not exists public.member_sms_settings (
  account_id uuid primary key references public.accounts(id) on delete cascade,
  phone_e164 text unique check (phone_e164 is null or phone_e164 ~ '^\+[1-9][0-9]{7,14}$'),
  alerts_opted_in boolean not null default false,
  consent_accepted_at timestamptz,
  consent_text text not null default '' check (char_length(consent_text) <= 500),
  carrier_opted_out boolean not null default false,
  updated_at timestamptz not null default now(),
  check (
    not alerts_opted_in
    or (phone_e164 is not null and consent_accepted_at is not null and carrier_opted_out = false)
  )
);

create table if not exists public.stayblz_sms_sender (
  id uuid primary key default gen_random_uuid(),
  from_e164 text not null unique check (from_e164 ~ '^\+[1-9][0-9]{7,14}$'),
  telnyx_phone_number_id text,
  messaging_profile_id text,
  status text not null default 'active' check (status in ('active', 'disabled')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists stayblz_sms_sender_one_active
  on public.stayblz_sms_sender (status)
  where status = 'active';

create table if not exists public.sms_alert_sends (
  account_id uuid not null references public.accounts(id) on delete cascade,
  alert_id uuid not null,
  message_id uuid,
  created_at timestamptz not null default now(),
  primary key (account_id, alert_id)
);

create index if not exists sms_alert_sends_created on public.sms_alert_sends (created_at desc);

alter table public.member_sms_settings enable row level security;
alter table public.stayblz_sms_sender enable row level security;
alter table public.sms_alert_sends enable row level security;

revoke all on public.member_sms_settings, public.stayblz_sms_sender, public.sms_alert_sends from public, anon, authenticated;
grant select, insert, update, delete on public.member_sms_settings, public.stayblz_sms_sender, public.sms_alert_sends to service_role;

notify pgrst, 'reload schema';
commit;
