-- Care simple share: a trainer, vet, or farrier assignment with a stay log and a day-rate bill.
-- Additive. Does not change care_providers, claims, or transfers.
-- No email or SMS is sent from here. No payment is taken.
-- RLS on, no browser grants, service role only. Not applied until Jason approves it.
begin;

create table if not exists public.care_shares (
  id uuid primary key default gen_random_uuid(),
  horse_id uuid not null references public.owner_horses(id) on delete cascade,
  role text not null check (role in ('trainer', 'vet', 'farrier')),
  permission text not null default 'add_records' check (permission in ('view', 'add_records')),
  invitee_account_id uuid references public.accounts(id) on delete set null,
  invitee_name text not null default '' check (char_length(invitee_name) <= 120),
  invitee_email text not null default '' check (char_length(invitee_email) <= 254),
  invitee_phone text not null default '' check (char_length(invitee_phone) <= 40),
  status text not null default 'invited' check (status in ('invited', 'active', 'ended')),
  token_hash text unique,
  token_expires timestamptz,
  day_rate_cents integer check (day_rate_cents is null or (day_rate_cents >= 0 and day_rate_cents <= 100000000)),
  arrived_at date,
  left_at date,
  access_after_leave text not null default 'view' check (access_after_leave in ('view', 'end')),
  created_by uuid not null references public.accounts(id) on delete cascade,
  created_at timestamptz not null default now(),
  ended_at timestamptz,
  ended_by uuid references public.accounts(id) on delete set null,
  check (left_at is null or arrived_at is null or left_at >= arrived_at)
);
create index if not exists care_shares_horse_idx on public.care_shares (horse_id, status);
create index if not exists care_shares_invitee_idx on public.care_shares (invitee_account_id, status);
create unique index if not exists care_shares_one_open_account
  on public.care_shares (horse_id, invitee_account_id)
  where invitee_account_id is not null and status in ('invited', 'active');
create unique index if not exists care_shares_one_open_email
  on public.care_shares (horse_id, lower(invitee_email))
  where invitee_email <> '' and status in ('invited', 'active');

create table if not exists public.care_stay_events (
  id uuid primary key default gen_random_uuid(),
  share_id uuid not null references public.care_shares(id) on delete cascade,
  field text not null check (field in ('arrived_at', 'left_at', 'day_rate_cents', 'permission', 'status')),
  old_value text not null default '' check (char_length(old_value) <= 40),
  new_value text not null default '' check (char_length(new_value) <= 40),
  changed_by uuid not null references public.accounts(id) on delete cascade,
  changed_at timestamptz not null default now(),
  needs_confirm boolean not null default false,
  confirmed_by uuid references public.accounts(id) on delete set null,
  confirmed_at timestamptz
);
create index if not exists care_stay_events_share_idx on public.care_stay_events (share_id, changed_at desc);

create table if not exists public.care_charges (
  id uuid primary key default gen_random_uuid(),
  share_id uuid not null references public.care_shares(id) on delete cascade,
  description text not null check (char_length(description) between 1 and 200),
  charged_on date not null,
  amount_cents integer not null check (amount_cents >= 0 and amount_cents <= 100000000),
  created_by uuid not null references public.accounts(id) on delete cascade,
  created_at timestamptz not null default now()
);
create index if not exists care_charges_share_idx on public.care_charges (share_id, charged_on);

do $$ declare t text; begin
  foreach t in array array['care_shares', 'care_stay_events', 'care_charges'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
  end loop;
end $$;

notify pgrst, 'reload schema';
commit;
