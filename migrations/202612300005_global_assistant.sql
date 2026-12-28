-- Global Self-Learning Stayblz AI. Additive. Deploy does not apply this file.
-- A person applies this by hand. Safe to re-run.
-- Rollback: migrations/202612300005_global_assistant.down.sql
-- Threads, messages, reminders, feedback, and draft/approved learned knowledge.
-- Every row is owned by one signed-in account. Learned knowledge is global only after admin approval.

begin;

create table if not exists public.global_assistant_threads (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.accounts(id) on delete cascade,
  route text check (route is null or char_length(route) <= 240),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists global_assistant_threads_user
  on public.global_assistant_threads (user_id, updated_at desc);

create table if not exists public.global_assistant_messages (
  id uuid primary key default gen_random_uuid(),
  thread_id uuid not null references public.global_assistant_threads(id) on delete cascade,
  user_id uuid not null references public.accounts(id) on delete cascade,
  role text not null check (role in ('user', 'assistant')),
  body text not null check (char_length(body) <= 8000),
  route text check (route is null or char_length(route) <= 240),
  payload jsonb not null default '{}'::jsonb,
  unanswered boolean not null default false,
  created_at timestamptz not null default now()
);

create index if not exists global_assistant_messages_thread
  on public.global_assistant_messages (thread_id, created_at);
create index if not exists global_assistant_messages_user
  on public.global_assistant_messages (user_id, created_at desc);

create table if not exists public.global_assistant_reminders (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.accounts(id) on delete cascade,
  title text not null check (char_length(btrim(title)) between 1 and 200),
  body text check (body is null or char_length(body) <= 2000),
  due_at timestamptz not null,
  status text not null default 'open' check (status in ('open', 'completed', 'snoozed', 'dismissed')),
  entity_type text not null default 'general' check (entity_type in (
    'invoice', 'owner', 'horse', 'nomination', 'race', 'general'
  )),
  entity_id text check (entity_id is null or char_length(entity_id) <= 80),
  action_route text check (action_route is null or char_length(action_route) <= 240),
  snoozed_until timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists global_assistant_reminders_user_due
  on public.global_assistant_reminders (user_id, status, due_at);

create table if not exists public.global_assistant_feedback (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.accounts(id) on delete cascade,
  message_id uuid references public.global_assistant_messages(id) on delete set null,
  thread_id uuid references public.global_assistant_threads(id) on delete set null,
  rating text not null check (rating in ('up', 'down')),
  correction text check (correction is null or char_length(correction) <= 2000),
  question text check (question is null or char_length(question) <= 4000),
  reply text check (reply is null or char_length(reply) <= 8000),
  route text check (route is null or char_length(route) <= 240),
  created_at timestamptz not null default now()
);

create index if not exists global_assistant_feedback_created
  on public.global_assistant_feedback (created_at desc);
create index if not exists global_assistant_feedback_user
  on public.global_assistant_feedback (user_id, created_at desc);

create table if not exists public.global_assistant_knowledge (
  id uuid primary key default gen_random_uuid(),
  status text not null default 'draft' check (status in ('draft', 'approved', 'rejected')),
  title text not null check (char_length(btrim(title)) between 1 and 160),
  body text not null check (char_length(btrim(body)) between 1 and 4000),
  route text check (route is null or char_length(route) <= 240),
  keywords text[] not null default '{}',
  source_kind text not null check (source_kind in ('low_rated', 'unanswered', 'corrected')),
  source_question text check (source_question is null or char_length(source_question) <= 4000),
  source_feedback_ids uuid[] not null default '{}',
  reviewed_by uuid references public.accounts(id) on delete set null,
  reviewed_at timestamptz,
  review_note text check (review_note is null or char_length(review_note) <= 2000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists global_assistant_knowledge_status
  on public.global_assistant_knowledge (status, updated_at desc);

alter table public.global_assistant_threads enable row level security;
alter table public.global_assistant_messages enable row level security;
alter table public.global_assistant_reminders enable row level security;
alter table public.global_assistant_feedback enable row level security;
alter table public.global_assistant_knowledge enable row level security;

revoke all on public.global_assistant_threads from public, anon, authenticated;
revoke all on public.global_assistant_messages from public, anon, authenticated;
revoke all on public.global_assistant_reminders from public, anon, authenticated;
revoke all on public.global_assistant_feedback from public, anon, authenticated;
revoke all on public.global_assistant_knowledge from public, anon, authenticated;

grant select, insert, update, delete on public.global_assistant_threads to service_role;
grant select, insert, update, delete on public.global_assistant_messages to service_role;
grant select, insert, update, delete on public.global_assistant_reminders to service_role;
grant select, insert, update, delete on public.global_assistant_feedback to service_role;
grant select, insert, update, delete on public.global_assistant_knowledge to service_role;

notify pgrst, 'reload schema';
commit;
