-- Barn Watch invites, accepted viewers, alert prefs, and on-call order.
-- Additive. Not applied by deploy. Merging db/apply-requests/202701090008_barn_watch_access.apply
-- runs Apply migration. Until this file is applied, the API keeps this state in process memory
-- and a restart loses it.

begin;

create table if not exists public.barn_watch_invites (
  id uuid primary key default gen_random_uuid(),
  barn_id uuid not null,
  token_hash text not null unique,
  name text,
  email text,
  phone text,
  invited_user_id uuid,
  created_by uuid not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  accepted_at timestamptz,
  accepted_by uuid,
  declined_at timestamptz,
  declined_by uuid,
  revoked_at timestamptz,
  last_sent_channel text,
  last_sent_status text,
  last_sent_at timestamptz
);

create index if not exists barn_watch_invites_barn_idx
  on public.barn_watch_invites (barn_id, created_at desc);
create index if not exists barn_watch_invites_invited_user_idx
  on public.barn_watch_invites (invited_user_id)
  where invited_user_id is not null and accepted_at is null and declined_at is null and revoked_at is null;

create table if not exists public.barn_watch_viewers (
  barn_id uuid not null,
  user_id uuid not null,
  role text not null default 'viewer' check (role = 'viewer'),
  added_by uuid,
  created_at timestamptz not null default now(),
  source_invite_id uuid,
  primary key (barn_id, user_id)
);

create index if not exists barn_watch_viewers_user_idx
  on public.barn_watch_viewers (user_id);

create table if not exists public.barn_watch_alert_prefs (
  barn_id uuid not null,
  user_id uuid not null,
  in_app boolean not null default true,
  push boolean not null default true,
  sms boolean not null default true,
  email boolean not null default true,
  call boolean not null default true,
  updated_at timestamptz not null default now(),
  primary key (barn_id, user_id)
);

create table if not exists public.barn_watch_on_call (
  barn_id uuid not null,
  user_id uuid not null,
  position integer not null check (position >= 0),
  primary key (barn_id, user_id)
);

create index if not exists barn_watch_on_call_barn_idx
  on public.barn_watch_on_call (barn_id, position);

alter table public.barn_watch_invites enable row level security;
alter table public.barn_watch_viewers enable row level security;
alter table public.barn_watch_alert_prefs enable row level security;
alter table public.barn_watch_on_call enable row level security;
revoke all on public.barn_watch_invites from public, anon, authenticated;
revoke all on public.barn_watch_viewers from public, anon, authenticated;
revoke all on public.barn_watch_alert_prefs from public, anon, authenticated;
revoke all on public.barn_watch_on_call from public, anon, authenticated;
grant select, insert, update, delete on public.barn_watch_invites to service_role;
grant select, insert, update, delete on public.barn_watch_viewers to service_role;
grant select, insert, update, delete on public.barn_watch_alert_prefs to service_role;
grant select, insert, update, delete on public.barn_watch_on_call to service_role;

insert into public.notification_categories (key, label, description, sort, default_level, min_level, own_switches, audience)
values (
  'barn_watch',
  'Barn Watch',
  'Invites to watch a barn live, and foaling or camera alerts.',
  76,
  'all',
  'off',
  false,
  'everyone'
)
on conflict (key) do update set
  label = excluded.label,
  description = excluded.description,
  sort = excluded.sort,
  default_level = excluded.default_level;

insert into public.notification_kinds (kind, category, legacy) values
  ('barn_watch_invite', 'barn_watch', false)
on conflict (kind) do update set category = excluded.category, legacy = excluded.legacy;

notify pgrst, 'reload schema';

commit;
