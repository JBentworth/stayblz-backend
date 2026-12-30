-- New member notifications for every active member.
-- NOT applied to production. Deploy does not apply this file.
-- Additive only: queue tables, a "New members" preference, and the new_member_join alert kind.
-- Existing admin "New member" alerts (kind member) stay as they are.
-- RLS on, no browser grants, service role only.
begin;

insert into public.notification_categories (key, label, description, sort, default_level, min_level, own_switches, audience)
values (
  'new_member_joins',
  'New members',
  'When someone new joins Stayblz, with a chance to connect or follow.',
  77,
  'all',
  'off',
  false,
  'everyone'
)
on conflict (key) do update set
  label = excluded.label,
  description = excluded.description,
  sort = excluded.sort,
  default_level = excluded.default_level,
  min_level = excluded.min_level,
  own_switches = excluded.own_switches,
  audience = excluded.audience;

insert into public.notification_kinds (kind, category, legacy)
values ('new_member_join', 'new_member_joins', false)
on conflict (kind) do update set category = excluded.category, legacy = excluded.legacy;

create table if not exists public.new_member_batches (
  id uuid primary key default gen_random_uuid(),
  status text not null default 'open' check (status in ('open', 'ready', 'fanning', 'deferred', 'done', 'failed')),
  opens_at timestamptz not null default now(),
  closes_at timestamptz not null,
  cursor_id uuid,
  last_error text,
  created_at timestamptz not null default now(),
  finished_at timestamptz
);
create index if not exists new_member_batches_status_closes
  on public.new_member_batches (status, closes_at);

create table if not exists public.new_member_batch_members (
  account_id uuid primary key references public.accounts(id) on delete cascade,
  batch_id uuid not null references public.new_member_batches(id) on delete cascade,
  display_name text not null check (char_length(display_name) between 1 and 120),
  queued_at timestamptz not null default now()
);
create index if not exists new_member_batch_members_batch
  on public.new_member_batch_members (batch_id, queued_at);

create table if not exists public.new_member_recipient_sends (
  user_id uuid primary key references public.accounts(id) on delete cascade,
  last_sent_at timestamptz not null default now()
);

create table if not exists public.new_member_deferred (
  user_id uuid not null references public.accounts(id) on delete cascade,
  batch_id uuid not null references public.new_member_batches(id) on delete cascade,
  send_after timestamptz not null,
  primary key (user_id, batch_id)
);
create index if not exists new_member_deferred_due
  on public.new_member_deferred (send_after);

create table if not exists public.new_member_fanout_health (
  id boolean primary key default true check (id),
  last_success_at timestamptz,
  last_error text,
  last_error_at timestamptz,
  last_batch_id uuid,
  pending_joins integer not null default 0,
  updated_at timestamptz not null default now()
);
insert into public.new_member_fanout_health (id) values (true) on conflict (id) do nothing;

do $$ declare t text; begin
  foreach t in array array[
    'new_member_batches',
    'new_member_batch_members',
    'new_member_recipient_sends',
    'new_member_deferred',
    'new_member_fanout_health'
  ] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
  end loop;
end $$;

notify pgrst, 'reload schema';
commit;
