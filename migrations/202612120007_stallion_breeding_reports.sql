-- Stallion breeding reports. Apply after 202612120006_registry_document_center.sql.
-- A report can be prepared only by a registry-documented owner or a staff-approved agent.
-- Not applied until Jason approves it.
begin;

create table if not exists public.breeding_report_agents (
  id uuid primary key default gen_random_uuid(),
  scope text not null check (scope in ('farm', 'stallion')),
  farm_id uuid references public.stallion_farms(id) on delete cascade,
  stallion_id uuid references public.stallions(id) on delete cascade,
  user_id uuid not null references public.accounts(id) on delete cascade,
  status text not null default 'pending' check (status in ('pending', 'approved', 'revoked')),
  proof_path text,
  granted_by uuid references public.accounts(id) on delete set null,
  decided_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (
    (scope = 'farm' and farm_id is not null)
    or (scope = 'stallion' and stallion_id is not null)
  ),
  check (status <> 'approved' or (granted_by is not null and granted_by <> user_id))
);
create index if not exists breeding_report_agents_user_idx on public.breeding_report_agents (user_id, status);
create index if not exists breeding_report_agents_stallion_idx on public.breeding_report_agents (stallion_id, status);

create table if not exists public.breeding_reports (
  id uuid primary key default gen_random_uuid(),
  stallion_id uuid not null references public.stallions(id) on delete cascade,
  season_year integer not null check (season_year between 2000 and 2100),
  registry text not null check (registry in ('AQHA', 'JC')),
  document_key text not null check (char_length(document_key) between 1 and 80),
  status text not null default 'draft'
    check (status in ('draft', 'downloaded', 'signed_uploaded', 'submitted', 'accepted', 'returned')),
  method text check (method is null or method in ('online', 'mail', 'fax', 'email')),
  submitted_on date,
  tracking_number text not null default '' check (char_length(tracking_number) <= 80),
  mares jsonb not null default '[]' check (jsonb_typeof(mares) = 'array'),
  created_by uuid not null references public.accounts(id) on delete cascade,
  updated_at timestamptz not null default now(),
  unique (stallion_id, season_year)
);
create index if not exists breeding_reports_season_idx on public.breeding_reports (season_year) where status <> 'draft';

alter table public.breeding_report_agents enable row level security;
alter table public.breeding_reports enable row level security;
revoke all on public.breeding_report_agents, public.breeding_reports from public, anon, authenticated;
grant select, insert, update, delete on public.breeding_report_agents, public.breeding_reports to service_role;

notify pgrst, 'reload schema';
commit;
