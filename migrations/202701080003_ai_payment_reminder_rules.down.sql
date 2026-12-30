drop table if exists public.billing_reminder_activity;
drop index if exists public.billing_reminder_drafts_one_pending_invoice;
create unique index if not exists billing_reminder_drafts_one_pending
  on public.billing_reminder_drafts (stable_id, client_id)
  where status = 'pending';
alter table public.billing_reminder_drafts drop column if exists rule_slot;
alter table public.billing_reminder_drafts drop column if exists invoice_id;
alter table public.billing_invoices drop column if exists reminder_viewed_at;
alter table public.billing_reminder_settings drop column if exists rules;
