-- Telnyx SMS. Each barn sends from its own number. A STOP reply opts out of that barn only.
-- Not applied by deploy. A person applies it by hand after FEATURE_SMS is reviewed.

create table public.stable_sms_numbers (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid not null unique,
  from_e164 text not null unique,
  telnyx_phone_number_id text,
  messaging_profile_id text,
  status text not null default 'active',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.sms_opt_outs (
  stable_id uuid not null,
  phone_e164 text not null,
  opted_out boolean not null default true,
  source text not null default 'inbound',
  updated_at timestamptz not null default now(),
  primary key (stable_id, phone_e164)
);

create table public.sms_messages (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid,
  account_id uuid,
  client_id uuid,
  invoice_id uuid,
  direction text not null check (direction in ('outbound', 'inbound')),
  to_e164 text not null,
  from_e164 text not null,
  body text not null default '',
  provider text not null default 'telnyx' check (provider = 'telnyx'),
  provider_message_id text,
  status text not null default 'queued',
  segment_count integer not null default 1 check (segment_count >= 1),
  billed_cents integer not null default 0 check (billed_cents >= 0),
  error_message text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index sms_messages_stable on public.sms_messages (stable_id, created_at desc);
create index sms_messages_provider on public.sms_messages (provider_message_id) where provider_message_id is not null;

create table public.sms_usage_charges (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid not null,
  account_id uuid,
  message_id uuid not null,
  segment_count integer not null check (segment_count >= 1),
  billed_cents integer not null check (billed_cents >= 0),
  created_at timestamptz not null default now()
);

create index sms_usage_stable on public.sms_usage_charges (stable_id, created_at desc);
