-- Review notes, resubmission count, refresh lock, and billing retry state. Additive.
alter table public.barn_sms_registrations
  add column if not exists resubmit_count integer not null default 0,
  add column if not exists review_notes text,
  add column if not exists refresh_lock_until timestamptz,
  add column if not exists setup_attempt integer not null default 0,
  add column if not exists setup_payment_id uuid,
  add column if not exists campaign_reference_id text,
  add column if not exists monthly_period text,
  add column if not exists monthly_attempts integer not null default 0,
  add column if not exists monthly_last_attempt_at timestamptz,
  add column if not exists last_cancelled_at timestamptz,
  add column if not exists campaign_generation integer not null default 0,
  add column if not exists provision_attempts integer not null default 0,
  add column if not exists provision_last_attempt_at timestamptz,
  add column if not exists monthly_key_attempt integer not null default 0;
