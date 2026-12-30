-- Suggested AI payment reminders. Barn staff review every message before it is sent.
-- Not applied by deploy. Apply by hand with Actions → "Apply AI payment reminders migration".
-- Safe to run twice. Does not change invoices, payments, fees, or collections autopilot.

create table if not exists public.billing_reminder_settings (
  stable_id uuid primary key,
  enabled boolean not null default false,
  default_tone text not null default 'friendly' check (default_tone in ('friendly', 'firm', 'final')),
  cadence_days integer[] not null default array[-3, 0, 7, 14, 30],
  quiet_start_hour smallint not null default 20 check (quiet_start_hour between 0 and 23),
  quiet_end_hour smallint not null default 8 check (quiet_end_hour between 0 and 23),
  updated_at timestamptz not null default now(),
  updated_by uuid
);

create table if not exists public.billing_reminder_drafts (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid not null,
  client_id uuid not null,
  invoice_ids uuid[] not null default '{}',
  tone text not null check (tone in ('friendly', 'firm', 'final')),
  channel text not null check (channel in ('email', 'sms', 'in_app')),
  subject text not null default '' check (length(subject) <= 160),
  body text not null default '' check (length(body) <= 2000),
  status text not null default 'pending' check (status in ('pending', 'sent', 'dismissed')),
  used_model boolean not null default false,
  created_at timestamptz not null default now(),
  reviewed_at timestamptz,
  reviewed_by uuid
);

create index if not exists billing_reminder_drafts_stable_pending
  on public.billing_reminder_drafts (stable_id, status, created_at desc);

-- Safe to run twice. After 202701080009, pending drafts are unique per invoice,
-- so this older per-client index is created only while that column is absent.
do $$
begin
  if not exists (
    select 1
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'billing_reminder_drafts'
      and column_name = 'invoice_id'
  ) then
    create unique index if not exists billing_reminder_drafts_one_pending
      on public.billing_reminder_drafts (stable_id, client_id)
      where status = 'pending';
  end if;
end $$;

alter table public.billing_reminder_settings enable row level security;
alter table public.billing_reminder_drafts enable row level security;
revoke all on public.billing_reminder_settings from public, anon, authenticated;
revoke all on public.billing_reminder_drafts from public, anon, authenticated;
grant select, insert, update, delete on public.billing_reminder_settings to service_role;
grant select, insert, update, delete on public.billing_reminder_drafts to service_role;
