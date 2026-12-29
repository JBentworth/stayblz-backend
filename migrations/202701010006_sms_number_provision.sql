-- Barn texting numbers can be reused from the Stayblz Telnyx profile or bought once per barn.
-- Additive. Deploy does not apply this. A person applies it after review.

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
