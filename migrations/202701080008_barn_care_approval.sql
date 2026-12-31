-- Vet and farrier owner-approval threshold. Additive. Not applied by deploy.
-- Charges at or under the threshold save as usual. Above the threshold they wait
-- for owner approval unless the barn records an emergency override.

begin;

create table if not exists public.barn_care_approval_settings (
  stable_id uuid primary key,
  threshold_cents bigint not null default 0 check (threshold_cents >= 0 and threshold_cents <= 100000000),
  updated_by uuid,
  updated_at timestamptz not null default now()
);

create table if not exists public.barn_care_approvals (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid not null,
  horse_id uuid,
  horse_name text not null default '',
  category text not null check (category in ('vet', 'farrier')),
  description text not null,
  cost_cents bigint not null check (cost_cents > 0),
  markup_bps integer not null default 0,
  status text not null default 'pending' check (status in ('pending', 'approved', 'emergency')),
  charge_id uuid,
  emergency_reason text not null default '',
  created_by uuid,
  decided_by uuid,
  created_at timestamptz not null default now(),
  decided_at timestamptz
);

create index if not exists barn_care_approvals_stable
  on public.barn_care_approvals (stable_id, status, created_at desc);

alter table public.barn_care_approval_settings enable row level security;
alter table public.barn_care_approvals enable row level security;
revoke all on public.barn_care_approval_settings from public, anon, authenticated;
revoke all on public.barn_care_approvals from public, anon, authenticated;
grant select, insert, update, delete on public.barn_care_approval_settings to service_role;
grant select, insert, update, delete on public.barn_care_approvals to service_role;

notify pgrst, 'reload schema';
commit;
