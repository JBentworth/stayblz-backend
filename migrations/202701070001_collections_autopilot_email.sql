-- Fresh opt-in before Collections autopilot emails clients.
-- Additive. Not applied by deploy. Existing autopilot barns stay non-emailing until someone opts in.
-- Undo: migrations/202701070001_collections_autopilot_email.down.sql

alter table public.billing_collection_settings
  add column if not exists email_opt_in boolean not null default false,
  add column if not exists email_opt_in_by uuid,
  add column if not exists email_opt_in_at timestamptz;
