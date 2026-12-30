-- Fresh opt-in before Collections autopilot emails clients.
-- Additive. Not applied by deploy. Existing autopilot barns stay non-emailing until someone opts in.
-- Undo: migrations/202701070001_collections_autopilot_email.down.sql

alter table public.billing_collection_settings
  add column if not exists email_opt_in boolean not null default false,
  add column if not exists email_opt_in_by uuid,
  add column if not exists email_opt_in_at timestamptz;

-- One durable claim per invoice per Denver day so a send that left but was not recorded
-- cannot email or text the same invoice again on the next hourly run.
create table if not exists public.billing_collection_autopilot_claims (
  stable_id uuid not null,
  invoice_id uuid not null,
  sent_on date not null,
  created_at timestamptz not null default now(),
  primary key (stable_id, invoice_id, sent_on)
);

notify pgrst, 'reload schema';
