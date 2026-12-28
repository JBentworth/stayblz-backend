-- Multi-horse handoff V1: an owner sends one or more horses to a trainer or breeding farm
-- by text (Telnyx) and/or email (Resend), with a shareable /handoff/:token link.
-- NOT applied to production. Deploy does not apply this file. Apply only with Jason's approval
-- through Actions -> "Apply horse handoff migration".
-- Additive only: two new tables, no changes to existing tables. Safe to re-run.
-- recipient_role already allows 'sale' and 'auction_consignment' for later handoff kinds.
-- RLS on, no browser grants, service role only (matches the other share tables).
begin;

create table if not exists public.horse_handoffs (
  id uuid primary key default gen_random_uuid(),
  sender_id uuid not null references public.accounts(id) on delete cascade,
  recipient_role text not null check (recipient_role in ('trainer', 'breeding_farm', 'sale', 'auction_consignment')),
  recipient_name text not null check (char_length(btrim(recipient_name)) between 1 and 120),
  recipient_phone text check (recipient_phone is null or char_length(recipient_phone) <= 20),
  recipient_email text check (recipient_email is null or char_length(recipient_email) <= 254),
  note text check (note is null or char_length(note) <= 500),
  token text not null unique check (token ~ '^[0-9a-f]{64}$'),
  status text not null default 'sent' check (status in ('sent', 'accepted', 'declined', 'canceled', 'returned')),
  sent_at timestamptz not null default now(),
  opened_at timestamptz,
  accepted_at timestamptz,
  accepted_by uuid references public.accounts(id) on delete set null,
  declined_at timestamptz,
  canceled_at timestamptz,
  returned_at timestamptz,
  last_reminded_at timestamptz,
  reminder_count int not null default 0 check (reminder_count between 0 and 10),
  sms_status text not null default 'none' check (sms_status in ('none', 'sent', 'failed', 'off')),
  email_status text not null default 'none' check (email_status in ('none', 'sent', 'failed', 'off')),
  -- Warm Barn Office lead: set when a trainer or breeding farm accepts, so Barn Office can follow up.
  barn_office_lead_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (recipient_phone is not null or recipient_email is not null)
);

create table if not exists public.horse_handoff_horses (
  id uuid primary key default gen_random_uuid(),
  handoff_id uuid not null references public.horse_handoffs(id) on delete cascade,
  horse_id uuid not null references public.owner_horses(id) on delete cascade,
  returned_at timestamptz,
  returned_by uuid references public.accounts(id) on delete set null,
  -- Owner's status/strategy note after the horse comes back.
  return_strategy text check (return_strategy is null or char_length(return_strategy) <= 500),
  strategy_updated_at timestamptz,
  created_at timestamptz not null default now(),
  unique (handoff_id, horse_id)
);

create index if not exists horse_handoffs_sender_idx on public.horse_handoffs (sender_id, sent_at desc);
create index if not exists horse_handoffs_accepted_by_idx on public.horse_handoffs (accepted_by, accepted_at desc) where accepted_by is not null;
create index if not exists horse_handoffs_open_reminders_idx on public.horse_handoffs (sent_at) where status = 'sent';
create index if not exists horse_handoffs_barn_office_lead_idx on public.horse_handoffs (barn_office_lead_at) where barn_office_lead_at is not null;
create index if not exists horse_handoff_horses_horse_idx on public.horse_handoff_horses (horse_id);

alter table public.horse_handoffs enable row level security;
alter table public.horse_handoff_horses enable row level security;
revoke all on public.horse_handoffs from public, anon, authenticated;
revoke all on public.horse_handoff_horses from public, anon, authenticated;
grant select, insert, update, delete on public.horse_handoffs to service_role;
grant select, insert, update, delete on public.horse_handoff_horses to service_role;

notify pgrst, 'reload schema';
commit;
