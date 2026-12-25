-- QuickBooks import for Barn Office. Additive. Not applied by deploy.
-- Tokens are stored encrypted. Import batches can be undone.

begin;

create table if not exists public.quickbooks_connections (
  stable_id uuid primary key,
  realm_id text not null check (char_length(btrim(realm_id)) between 1 and 40),
  access_token_enc text not null,
  refresh_token_enc text not null,
  access_expires_at timestamptz not null,
  connected_by uuid,
  updated_at timestamptz not null default now()
);

create table if not exists public.quickbooks_oauth_states (
  state text primary key,
  stable_id uuid not null,
  user_id uuid not null,
  expires_at timestamptz not null
);

create table if not exists public.quickbooks_import_batches (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid not null,
  source text not null check (source in ('qbo', 'desktop')),
  status text not null default 'preview' check (status in ('preview', 'imported', 'undone')),
  summary jsonb not null default '{}'::jsonb,
  created_by uuid,
  created_at timestamptz not null default now(),
  imported_at timestamptz,
  undone_at timestamptz
);

create table if not exists public.quickbooks_import_rows (
  id uuid primary key default gen_random_uuid(),
  batch_id uuid not null references public.quickbooks_import_batches(id) on delete cascade,
  stable_id uuid not null,
  kind text not null check (kind in ('client', 'horse', 'invoice', 'item', 'schedule', 'payment')),
  external_id text not null,
  local_id uuid,
  payload jsonb not null default '{}'::jsonb,
  unique (stable_id, kind, external_id)
);

create index if not exists quickbooks_import_batches_stable
  on public.quickbooks_import_batches (stable_id, created_at desc);

alter table public.quickbooks_connections enable row level security;
alter table public.quickbooks_oauth_states enable row level security;
alter table public.quickbooks_import_batches enable row level security;
alter table public.quickbooks_import_rows enable row level security;

revoke all on public.quickbooks_connections from public, anon, authenticated;
revoke all on public.quickbooks_oauth_states from public, anon, authenticated;
revoke all on public.quickbooks_import_batches from public, anon, authenticated;
revoke all on public.quickbooks_import_rows from public, anon, authenticated;

grant select, insert, update, delete on public.quickbooks_connections to service_role;
grant select, insert, update, delete on public.quickbooks_oauth_states to service_role;
grant select, insert, update, delete on public.quickbooks_import_batches to service_role;
grant select, insert, update, delete on public.quickbooks_import_rows to service_role;

notify pgrst, 'reload schema';
commit;
