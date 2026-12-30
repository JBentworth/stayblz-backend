alter table public.barn_sms_registrations
  drop column if exists provision_last_attempt_at,
  drop column if exists provision_attempts,
  drop column if exists campaign_generation,
  drop column if exists last_cancelled_at,
  drop column if exists monthly_last_attempt_at,
  drop column if exists monthly_attempts,
  drop column if exists monthly_period,
  drop column if exists campaign_reference_id,
  drop column if exists setup_payment_id,
  drop column if exists setup_attempt,
  drop column if exists refresh_lock_until,
  drop column if exists review_notes,
  drop column if exists resubmit_count;
