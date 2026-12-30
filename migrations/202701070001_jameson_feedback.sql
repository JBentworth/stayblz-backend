-- Jameson product-feedback assistant for Stayblz Chat groups.
-- Additive. Does not change chat_send or other chat_* functions.
-- Not applied by deploy. Undo: migrations/202701070001_jameson_feedback.down.sql
-- Until this file is applied, chat threads omit Jameson and toggle/review routes answer 503 schema_pending.

begin;

create table if not exists public.chat_jameson (
  chat_kind text not null check (chat_kind in ('personal', 'team')),
  conversation_id uuid not null,
  enabled boolean not null default false,
  enabled_by uuid references auth.users(id) on delete set null,
  enabled_at timestamptz,
  updated_at timestamptz not null default now(),
  primary key (chat_kind, conversation_id)
);

create table if not exists public.jameson_feedback (
  id uuid primary key default gen_random_uuid(),
  chat_kind text not null check (chat_kind in ('personal', 'team')),
  conversation_id uuid not null,
  conversation_title text not null default '',
  message_id uuid not null,
  sender_id uuid,
  sender_name text not null default '',
  body text not null default '',
  attachment_name text,
  removed boolean not null default false,
  sent_at timestamptz not null default now(),
  captured_at timestamptz not null default now(),
  unique (chat_kind, message_id)
);

create index if not exists jameson_feedback_captured
  on public.jameson_feedback (captured_at desc, id desc);
create index if not exists jameson_feedback_conversation
  on public.jameson_feedback (chat_kind, conversation_id, captured_at desc);

alter table public.chat_jameson enable row level security;
alter table public.jameson_feedback enable row level security;
revoke all on public.chat_jameson from public, anon, authenticated;
revoke all on public.jameson_feedback from public, anon, authenticated;
grant select, insert, update, delete on public.chat_jameson to service_role;
grant select, insert, update, delete on public.jameson_feedback to service_role;

commit;
