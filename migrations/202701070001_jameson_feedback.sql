-- Jameson product-feedback assistant for Stayblz group chats.
-- NOT applied to production. Deploy does not apply this file. Apply only with Jason's approval
-- through Actions -> "Apply Jameson feedback migration".
-- Additive only: two new tables. Existing chats keep working if this file is not applied.
-- RLS on, no browser grants, service role only.
begin;

create table if not exists public.jameson_channels (
  kind text not null check (kind in ('personal', 'team')),
  conversation_id uuid not null,
  stable_id uuid,
  enabled boolean not null default false,
  updated_by uuid references public.accounts(id) on delete set null,
  updated_at timestamptz not null default now(),
  primary key (kind, conversation_id)
);

create table if not exists public.jameson_feedback (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('personal', 'team')),
  conversation_id uuid not null,
  stable_id uuid,
  message_id uuid not null,
  channel_title text not null default '' check (char_length(channel_title) <= 120),
  author_id uuid references public.accounts(id) on delete set null,
  author_name text not null default '' check (char_length(author_name) <= 120),
  body text not null check (char_length(body) between 1 and 4000),
  sent_at timestamptz not null,
  message_path text not null check (char_length(message_path) <= 240),
  status text not null default 'new' check (status in ('new', 'planned', 'in_progress', 'shipped')),
  posted_update_at timestamptz,
  posted_update_body text check (posted_update_body is null or char_length(posted_update_body) between 1 and 4000),
  posted_message_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (kind, message_id)
);

create index if not exists jameson_channels_enabled_idx
  on public.jameson_channels (kind, conversation_id) where enabled;
create index if not exists jameson_feedback_status_idx
  on public.jameson_feedback (status, sent_at desc);
create index if not exists jameson_feedback_conversation_idx
  on public.jameson_feedback (kind, conversation_id, sent_at desc);

alter table public.jameson_channels enable row level security;
alter table public.jameson_feedback enable row level security;
revoke all on public.jameson_channels from public, anon, authenticated;
revoke all on public.jameson_feedback from public, anon, authenticated;
grant select, insert, update, delete on public.jameson_channels to service_role;
grant select, insert, update, delete on public.jameson_feedback to service_role;

notify pgrst, 'reload schema';
commit;
