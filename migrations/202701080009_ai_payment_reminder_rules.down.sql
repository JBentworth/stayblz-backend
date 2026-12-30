-- Safe to run twice, including after 202701080008 has already been rolled back.
drop table if exists public.billing_reminder_activity;
drop index if exists public.billing_reminder_drafts_one_pending_invoice;

do $$
begin
  if to_regclass('public.billing_reminder_drafts') is not null then
    alter table public.billing_reminder_drafts drop column if exists rule_slot;
    alter table public.billing_reminder_drafts drop column if exists invoice_id;
    create unique index if not exists billing_reminder_drafts_one_pending
      on public.billing_reminder_drafts (stable_id, client_id)
      where status = 'pending';
  end if;
  if to_regclass('public.billing_invoices') is not null then
    alter table public.billing_invoices drop column if exists reminder_viewed_at;
  end if;
  if to_regclass('public.billing_reminder_settings') is not null then
    alter table public.billing_reminder_settings drop column if exists rules;
  end if;
end $$;
