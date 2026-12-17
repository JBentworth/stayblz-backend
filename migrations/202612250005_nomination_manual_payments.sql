-- Payments an owner already made outside Stayblz, plus one reminder claim per installment lead.
-- Additive. Not applied by this file.
begin;

create table if not exists public.nomination_manual_payments (
  id uuid primary key,
  user_id uuid not null references public.accounts(id) on delete cascade,
  horse_id uuid not null references public.owner_horses(id) on delete cascade,
  deadline_id uuid not null references public.nomination_deadlines(id) on delete cascade,
  installment_key text not null check (char_length(installment_key) between 1 and 80),
  race_id uuid references public.nomination_races(id) on delete set null,
  amount_cents int not null check (amount_cents >= 0 and amount_cents <= 100000000),
  paid_on date not null,
  method text not null check (method in ('check', 'track_website', 'cash', 'wire', 'other')),
  reference text not null default '' check (char_length(reference) <= 80),
  note text not null default '' check (char_length(note) <= 500),
  receipt_url text not null default '' check (char_length(receipt_url) <= 500),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists nomination_manual_payments_installment_idx
  on public.nomination_manual_payments (user_id, horse_id, deadline_id);

create index if not exists nomination_manual_payments_horse_idx
  on public.nomination_manual_payments (horse_id, deadline_id);

-- One row per person, horse, installment, and lead. The default leads are 14, 7, and 2 days.
-- 30 and 1 are there when the owner picks those chips.
create table if not exists public.nomination_installment_reminders (
  account_id uuid not null references public.accounts(id) on delete cascade,
  horse_id uuid not null references public.owner_horses(id) on delete cascade,
  deadline_id uuid not null references public.nomination_deadlines(id) on delete cascade,
  step text not null check (step in ('d30', 'd14', 'd7', 'd2', 'd1')),
  sent_at timestamptz not null default now(),
  primary key (account_id, horse_id, deadline_id, step)
);

-- Per installment. Missing row means on, at 14, 7, and 2 days.
create table if not exists public.nomination_installment_reminder_prefs (
  user_id uuid not null references public.accounts(id) on delete cascade,
  horse_id uuid not null references public.owner_horses(id) on delete cascade,
  deadline_id uuid not null references public.nomination_deadlines(id) on delete cascade,
  enabled boolean not null default true,
  days int[] not null default '{14,7,2}',
  primary key (user_id, horse_id, deadline_id)
);

commit;
