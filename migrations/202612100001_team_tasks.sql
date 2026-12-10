-- Team tasks (2026-12-10): the admins' and QA's own task board inside Stayblz. QA report what they found, give it a
-- priority and a person, add screenshots; the team comments and moves it To do → Doing → To push → Done.
-- Admins and superadmins only (the API checks the role on every route). Like every Stayblz table: RLS on, no browser
-- grants; only the API's service role reads and writes.

create table if not exists public.team_tasks (
  id uuid primary key default gen_random_uuid(),
  number bigint generated always as identity unique,
  title text not null check (length(btrim(title)) between 1 and 160),
  details text not null default '' check (length(details) <= 8000),
  status text not null default 'todo' check (status in ('todo', 'doing', 'to_push', 'done')),
  priority text not null default 'normal' check (priority in ('urgent', 'high', 'normal', 'low')),
  kind text not null default 'bug' check (kind in ('bug', 'feature', 'design', 'question', 'chore')),
  area text not null default '' check (length(area) <= 60),
  assignee_id uuid references public.accounts(id) on delete set null,
  created_by uuid references public.accounts(id) on delete set null,
  due_on date,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  done_at timestamptz
);
create index if not exists team_tasks_status_idx on public.team_tasks (status, updated_at desc);
create index if not exists team_tasks_assignee_idx on public.team_tasks (assignee_id);

create table if not exists public.team_task_comments (
  id uuid primary key default gen_random_uuid(),
  task_id uuid not null references public.team_tasks(id) on delete cascade,
  author_id uuid references public.accounts(id) on delete set null,
  body text not null check (length(btrim(body)) between 1 and 4000),
  created_at timestamptz not null default now()
);
create index if not exists team_task_comments_task_idx on public.team_task_comments (task_id, created_at);

create table if not exists public.team_task_files (
  id uuid primary key default gen_random_uuid(),
  task_id uuid not null references public.team_tasks(id) on delete cascade,
  uploaded_by uuid references public.accounts(id) on delete set null,
  storage_path text not null unique check (storage_path ~ '^tasks/[0-9a-f-]{36}/[0-9a-f-]{36}\.(png|jpg|webp|gif)$'),
  name text not null check (length(name) between 1 and 200),
  content_type text not null check (content_type in ('image/png', 'image/jpeg', 'image/webp', 'image/gif')),
  size_bytes integer not null check (size_bytes between 1 and 10485760),
  created_at timestamptz not null default now()
);
create index if not exists team_task_files_task_idx on public.team_task_files (task_id, created_at);

alter table public.team_tasks enable row level security;
alter table public.team_task_comments enable row level security;
alter table public.team_task_files enable row level security;

revoke all on public.team_tasks, public.team_task_comments, public.team_task_files from public, anon, authenticated;
revoke all on sequence public.team_tasks_number_seq from public, anon, authenticated;
grant select, insert, update, delete on public.team_tasks, public.team_task_comments, public.team_task_files to service_role;

-- Alerts: a staff-only kind in the existing "For admins" category (assigned to you, a comment on your task, status).
insert into public.notification_kinds (kind, category, legacy) values ('task', 'admin', false)
on conflict (kind) do update set category = excluded.category, legacy = excluded.legacy;

notify pgrst, 'reload schema';
