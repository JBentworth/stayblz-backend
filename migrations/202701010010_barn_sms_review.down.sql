alter table public.barn_sms_registrations
  drop column if exists refresh_lock_until,
  drop column if exists review_notes,
  drop column if exists resubmit_count;
