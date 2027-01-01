-- Private shared horse watch groups (pinhooking / claiming alerts).
-- Members add horses, set a target claim price, comment, and get alerts when a
-- stored entry or sale catalog row appears. Deploy does not apply this file.
-- Apply with Actions → "Apply horse watch groups migration".
-- Additive only. RLS on, no browser grants, service role only.
begin;

create table if not exists public.horse_watch_groups (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(btrim(name)) between 1 and 80),
  owner_id uuid not null references public.accounts(id) on delete cascade,
  invite_token text not null unique check (invite_token ~ '^[0-9a-f]{48}$'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);
create index if not exists horse_watch_groups_owner_idx
  on public.horse_watch_groups (owner_id) where deleted_at is null;

create table if not exists public.horse_watch_group_members (
  group_id uuid not null references public.horse_watch_groups(id) on delete cascade,
  user_id uuid not null references public.accounts(id) on delete cascade,
  role text not null check (role in ('owner', 'member')),
  joined_at timestamptz not null default now(),
  primary key (group_id, user_id)
);
create index if not exists horse_watch_group_members_user_idx
  on public.horse_watch_group_members (user_id);

create table if not exists public.horse_watch_group_invites (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.horse_watch_groups(id) on delete cascade,
  invited_by uuid not null references public.accounts(id) on delete cascade,
  email text check (email is null or char_length(email) between 3 and 254),
  user_id uuid references public.accounts(id) on delete cascade,
  token text not null unique check (token ~ '^[0-9a-f]{48}$'),
  status text not null default 'pending' check (status in ('pending', 'accepted', 'declined', 'canceled')),
  created_at timestamptz not null default now(),
  accepted_at timestamptz,
  check (email is not null or user_id is not null)
);
create index if not exists horse_watch_group_invites_group_idx
  on public.horse_watch_group_invites (group_id, status);
create index if not exists horse_watch_group_invites_user_idx
  on public.horse_watch_group_invites (user_id) where user_id is not null and status = 'pending';

create table if not exists public.horse_watch_group_horses (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.horse_watch_groups(id) on delete cascade,
  horse_key text not null check (char_length(horse_key) between 1 and 480),
  horse_name text not null check (char_length(btrim(horse_name)) between 1 and 120),
  code text check (code is null or code in ('gallops', 'harness', 'greyhounds')),
  sire text check (sire is null or char_length(sire) <= 120),
  dam text check (dam is null or char_length(dam) <= 120),
  added_by uuid not null references public.accounts(id) on delete cascade,
  added_at timestamptz not null default now(),
  target_claim_usd integer check (target_claim_usd is null or (target_claim_usd >= 0 and target_claim_usd <= 10000000)),
  last_claiming_usd integer,
  last_race_kind text,
  next_entry jsonb,
  sale_hit jsonb,
  checked_at timestamptz,
  unique (group_id, horse_key)
);
create index if not exists horse_watch_group_horses_group_idx
  on public.horse_watch_group_horses (group_id, added_at desc);
create index if not exists horse_watch_group_horses_name_idx
  on public.horse_watch_group_horses (horse_name);

create table if not exists public.horse_watch_group_comments (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.horse_watch_groups(id) on delete cascade,
  horse_row_id uuid not null references public.horse_watch_group_horses(id) on delete cascade,
  parent_id uuid references public.horse_watch_group_comments(id) on delete cascade,
  author_id uuid not null references public.accounts(id) on delete cascade,
  body text not null check (char_length(btrim(body)) between 1 and 2000),
  created_at timestamptz not null default now()
);
create index if not exists horse_watch_group_comments_horse_idx
  on public.horse_watch_group_comments (horse_row_id, created_at);

create table if not exists public.horse_watch_group_alert_log (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.horse_watch_groups(id) on delete cascade,
  horse_row_id uuid not null references public.horse_watch_group_horses(id) on delete cascade,
  kind text not null check (kind in ('entry', 'sale')),
  ref text not null check (char_length(ref) between 1 and 160),
  created_at timestamptz not null default now(),
  unique (group_id, horse_row_id, kind, ref)
);

do $$ declare t text; begin
  foreach t in array array[
    'horse_watch_groups',
    'horse_watch_group_members',
    'horse_watch_group_invites',
    'horse_watch_group_horses',
    'horse_watch_group_comments',
    'horse_watch_group_alert_log'
  ] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
  end loop;
end $$;

insert into public.notification_categories (key, label, description, sort, default_level, min_level, own_switches, audience)
values (
  'watch_groups',
  'Horse watch groups',
  'Invites, comments, race entries, and sale catalogs for horses in your private groups.',
  75,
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
  ('watch_group_invite', 'watch_groups', false),
  ('watch_group_comment', 'watch_groups', false),
  ('watch_group_entry', 'watch_groups', false),
  ('watch_group_sale', 'watch_groups', false)
on conflict (kind) do update set category = excluded.category, legacy = excluded.legacy;

notify pgrst, 'reload schema';
commit;
