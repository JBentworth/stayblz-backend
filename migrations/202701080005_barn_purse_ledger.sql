-- Purse ledger for barn starts. Additive. Not applied by deploy.
-- Trainer percent defaults to 10%. Nothing is credited to a bill until the barn confirms.

begin;

create table if not exists public.barn_purse_settings (
  stable_id uuid primary key,
  trainer_bps integer not null default 1000 check (trainer_bps >= 0 and trainer_bps <= 10000),
  barn_stake_bps integer not null default 0 check (barn_stake_bps >= 0 and barn_stake_bps <= 10000),
  updated_by uuid,
  updated_at timestamptz not null default now()
);

create table if not exists public.barn_purse_starts (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid not null,
  horse_id uuid not null,
  race_date date not null,
  track text not null default '',
  earnings_cents bigint not null check (earnings_cents >= 0 and earnings_cents <= 10000000000),
  trainer_cents bigint not null,
  stake_cents bigint not null,
  net_cents bigint not null,
  credit_bill boolean not null default false,
  splits jsonb not null default '[]'::jsonb,
  created_by uuid,
  created_at timestamptz not null default now()
);

create index if not exists barn_purse_starts_horse
  on public.barn_purse_starts (stable_id, horse_id, race_date);

alter table public.barn_purse_settings enable row level security;
alter table public.barn_purse_starts enable row level security;
revoke all on public.barn_purse_settings from public, anon, authenticated;
revoke all on public.barn_purse_starts from public, anon, authenticated;
grant select, insert, update, delete on public.barn_purse_settings to service_role;
grant select, insert, update, delete on public.barn_purse_starts to service_role;

notify pgrst, 'reload schema';
commit;
