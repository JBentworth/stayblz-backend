-- Client Foaling Tracker shares. Apply after 202612310001_reproduction.sql.
-- Deploy does not apply this file. Safe to re-run.
-- public.repro_client_shares already stores one-horse report tokens, so live
-- multi-mare tracker shares use these tables instead of replacing that schema.
-- RLS on, no browser grants, service role only (matches the other repro_* tables).
begin;

create table if not exists public.repro_client_foaling_shares (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid not null references public.member_stables(id) on delete cascade,
  client_user_id uuid references auth.users(id) on delete set null,
  billing_client_id uuid references public.billing_clients(id) on delete set null,
  client_name text not null check (char_length(btrim(client_name)) between 1 and 120),
  client_email text check (client_email is null or char_length(client_email) <= 254),
  share_token text not null unique check (char_length(share_token) between 24 and 80),
  active boolean not null default true,
  include_photo_checkins boolean not null default true,
  include_shot_reminders boolean not null default true,
  include_camera_snapshots boolean not null default false,
  notify_on_foaling_alerts boolean not null default true,
  note text check (note is null or char_length(note) <= 2000),
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.repro_client_foaling_share_mares (
  id uuid primary key default gen_random_uuid(),
  share_id uuid not null references public.repro_client_foaling_shares(id) on delete cascade,
  mare_id uuid not null references public.repro_mares(id) on delete cascade,
  created_at timestamptz not null default now(),
  unique (share_id, mare_id)
);

create index if not exists repro_client_foaling_shares_stable_active
  on public.repro_client_foaling_shares (stable_id, active);
create index if not exists repro_client_foaling_shares_client_user_active
  on public.repro_client_foaling_shares (client_user_id, active);
create index if not exists repro_client_foaling_shares_token
  on public.repro_client_foaling_shares (share_token);
create index if not exists repro_client_foaling_shares_email_active
  on public.repro_client_foaling_shares (client_email, active)
  where client_email is not null;
create index if not exists repro_client_foaling_share_mares_mare
  on public.repro_client_foaling_share_mares (mare_id);
create index if not exists repro_client_foaling_share_mares_share
  on public.repro_client_foaling_share_mares (share_id);

alter table public.repro_client_foaling_shares enable row level security;
alter table public.repro_client_foaling_share_mares enable row level security;
revoke all on public.repro_client_foaling_shares from public, anon, authenticated;
revoke all on public.repro_client_foaling_share_mares from public, anon, authenticated;
grant select, insert, update, delete on public.repro_client_foaling_shares to service_role;
grant select, insert, update, delete on public.repro_client_foaling_share_mares to service_role;

notify pgrst, 'reload schema';
commit;
