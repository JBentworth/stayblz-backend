-- Undo 202701070001. Drops only the autopilot email opt-in columns and the daily send claim.

drop table if exists public.billing_collection_autopilot_claims;

alter table public.billing_collection_settings
  drop column if exists email_opt_in_at,
  drop column if exists email_opt_in_by,
  drop column if exists email_opt_in;

notify pgrst, 'reload schema';
