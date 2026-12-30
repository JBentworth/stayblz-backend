-- Review notes, resubmission count, and a refresh lock. Additive.
alter table public.barn_sms_registrations
  add column if not exists resubmit_count integer not null default 0,
  add column if not exists review_notes text,
  add column if not exists refresh_lock_until timestamptz;
