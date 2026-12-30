-- Reminder rules, pay-link views, and a per-invoice reminder log.
-- Additive. Not applied by deploy. Apply after 202701080008.
-- Safe to run twice. Does not change payments, fees, or collections autopilot.

alter table public.billing_reminder_settings
  add column if not exists rules jsonb not null default '[]'::jsonb;

alter table public.billing_invoices
  add column if not exists reminder_viewed_at timestamptz;

alter table public.billing_reminder_drafts
  add column if not exists invoice_id uuid;

alter table public.billing_reminder_drafts
  add column if not exists rule_slot smallint;

drop index if exists public.billing_reminder_drafts_one_pending;

create unique index if not exists billing_reminder_drafts_one_pending_invoice
  on public.billing_reminder_drafts (stable_id, invoice_id)
  where status = 'pending' and invoice_id is not null;

create table if not exists public.billing_reminder_activity (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid not null,
  invoice_id uuid not null,
  client_id uuid,
  rule_slot smallint,
  kind text not null check (kind in ('drafted', 'sent', 'viewed', 'paid', 'skipped')),
  channel text,
  body text not null default '' check (length(body) <= 2000),
  created_at timestamptz not null default now()
);

create index if not exists billing_reminder_activity_invoice
  on public.billing_reminder_activity (stable_id, invoice_id, created_at desc);

alter table public.billing_reminder_activity enable row level security;
revoke all on public.billing_reminder_activity from public, anon, authenticated;
grant select, insert, update, delete on public.billing_reminder_activity to service_role;
