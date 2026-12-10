-- Team tasks v2 (2026-12-11): the board grows into the team's project tool (user: "like Suprah's Project Management,
-- but ours, better and easy to use"). Adds board members who aren't admins (QA, bosses: user decision 2026-12-10,
-- "a members list, not the admin role"), projects, several people per task, start date, checklist, two more steps
-- (Later, QA check), groups with lists inside, @mentions, edited comments, files on comments (screenshots, screen recordings, PDFs), an
-- activity history, "new activity" marks, due-date reminders, and a "Team tasks" alert category for board members.
-- Like every Stayblz table: RLS on, no browser grants; only the API's service role reads and writes.

-- ---------- Who is on the board ----------
-- Admins and superadmins always are; anyone else only with this flag (set by an admin on the board itself).
alter table public.accounts add column if not exists team_tasks boolean not null default false;

-- p_by must be an active admin/superadmin (re-checked here, not only in the API). Returns the account id, or null
-- when there is no active account with that id. Every change is written to account_events.
create or replace function public.set_team_tasks_access(p_account uuid, p_on boolean, p_by uuid) returns uuid
language plpgsql security definer set search_path = '' as $$
declare found_id uuid;
begin
  if not exists (select 1 from public.accounts a where a.id = p_by and a.status = 'active'
                  and a.platform_role in ('admin', 'superadmin')) then
    raise exception 'not_allowed';
  end if;
  update public.accounts set team_tasks = coalesce(p_on, false), updated_at = now()
   where id = p_account and status = 'active' and team_tasks is distinct from coalesce(p_on, false)
   returning id into found_id;
  if found_id is null then
    select a.id into found_id from public.accounts a where a.id = p_account and a.status = 'active';
    return found_id; -- already set that way (or no such account: null)
  end if;
  insert into public.account_events (account_id, actor_id, event, detail)
  values (p_account, p_by, case when p_on then 'team_tasks.added' else 'team_tasks.removed' end, '{}'::jsonb);
  return found_id;
end $$;
revoke all on function public.set_team_tasks_access(uuid, boolean, uuid) from public, anon, authenticated;
grant execute on function public.set_team_tasks_access(uuid, boolean, uuid) to service_role;

-- ---------- Projects ----------
create table if not exists public.team_projects (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(btrim(name)) between 1 and 60),
  description text not null default '' check (length(description) <= 300),
  color text not null default 'emerald' check (color in ('emerald', 'blue', 'violet', 'amber', 'rose', 'teal', 'slate')),
  -- Shown as "Groups" on the board. Their order is the team's own (drag/move), and a group can take one type
  -- only ("Stayblz bugs" = bugs only): tasks in it get that type.
  position integer not null default 0,
  only_kind text check (only_kind in ('bug', 'feature', 'design', 'question', 'chore')),
  created_by uuid references public.accounts(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists team_projects_name_idx on public.team_projects (lower(btrim(name)));

-- Lists inside a group (e.g. "Stayblz bugs" → Log in, Chat, Paddock). Deleting a group deletes its lists; their
-- tasks stay on the board.
create table if not exists public.team_lists (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.team_projects(id) on delete cascade,
  name text not null check (length(btrim(name)) between 1 and 60),
  position integer not null default 0,
  created_by uuid references public.accounts(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists team_lists_name_idx on public.team_lists (project_id, lower(btrim(name)));

-- ---------- Tasks: project, start date, checklist, more steps, reminders ----------
alter table public.team_tasks add column if not exists project_id uuid references public.team_projects(id) on delete set null;
alter table public.team_tasks add column if not exists list_id uuid references public.team_lists(id) on delete set null;
alter table public.team_tasks add column if not exists start_on date;
alter table public.team_tasks add column if not exists checklist jsonb not null default '[]'::jsonb;
alter table public.team_tasks add column if not exists reminders_sent text[] not null default '{}';
alter table public.team_tasks drop constraint if exists team_tasks_checklist_check;
alter table public.team_tasks add constraint team_tasks_checklist_check
  check (jsonb_typeof(checklist) = 'array' and jsonb_array_length(checklist) <= 40 and octet_length(checklist::text) <= 12000);
-- Later (parked) · To do · Doing · To push (fixed, waiting for a release) · QA check (live, QA confirms) · Done.
alter table public.team_tasks drop constraint if exists team_tasks_status_check;
alter table public.team_tasks add constraint team_tasks_status_check
  check (status in ('later', 'todo', 'doing', 'to_push', 'check', 'done'));
create index if not exists team_tasks_project_idx on public.team_tasks (project_id);
create index if not exists team_tasks_list_idx on public.team_tasks (list_id) where list_id is not null;
create index if not exists team_tasks_due_idx on public.team_tasks (due_on) where status <> 'done' and due_on is not null;

-- Several people per task. assignee_id (v1) is copied in and then left unused.
create table if not exists public.team_task_assignees (
  task_id uuid not null references public.team_tasks(id) on delete cascade,
  account_id uuid not null references public.accounts(id) on delete cascade,
  added_at timestamptz not null default now(),
  primary key (task_id, account_id)
);
create index if not exists team_task_assignees_account_idx on public.team_task_assignees (account_id);
insert into public.team_task_assignees (task_id, account_id)
select t.id, t.assignee_id from public.team_tasks t where t.assignee_id is not null
on conflict do nothing;

-- ---------- Comments: @mentions, edits ----------
alter table public.team_task_comments add column if not exists mentions uuid[] not null default '{}';
alter table public.team_task_comments add column if not exists edited_at timestamptz;
-- A comment may be only files (a screen recording with no words); the API still refuses an empty one.
alter table public.team_task_comments drop constraint if exists team_task_comments_body_check;
alter table public.team_task_comments add constraint team_task_comments_body_check check (length(body) <= 4000);
create index if not exists team_task_comments_mentions_idx on public.team_task_comments using gin (mentions);

-- ---------- Files: screen recordings + PDFs, and files that belong to a comment ----------
alter table public.team_task_files add column if not exists comment_id uuid references public.team_task_comments(id) on delete cascade;
alter table public.team_task_files drop constraint if exists team_task_files_storage_path_check;
alter table public.team_task_files add constraint team_task_files_storage_path_check
  check (storage_path ~ '^tasks/[0-9a-f-]{36}/[0-9a-f-]{36}\.(png|jpg|webp|gif|mp4|webm|mov|pdf)$');
alter table public.team_task_files drop constraint if exists team_task_files_content_type_check;
alter table public.team_task_files add constraint team_task_files_content_type_check
  check (content_type in ('image/png', 'image/jpeg', 'image/webp', 'image/gif', 'video/mp4', 'video/webm',
                          'video/quicktime', 'application/pdf'));
alter table public.team_task_files drop constraint if exists team_task_files_size_bytes_check;
alter table public.team_task_files add constraint team_task_files_size_bytes_check check (size_bytes between 1 and 52428800);
create index if not exists team_task_files_comment_idx on public.team_task_files (comment_id) where comment_id is not null;

-- ---------- Activity history ----------
create table if not exists public.team_task_events (
  id bigint generated always as identity primary key,
  task_id uuid not null references public.team_tasks(id) on delete cascade,
  actor_id uuid references public.accounts(id) on delete set null,
  kind text not null check (kind in ('created', 'status', 'people', 'priority', 'due', 'project', 'list', 'kind', 'title')),
  from_value text not null default '' check (length(from_value) <= 200),
  to_value text not null default '' check (length(to_value) <= 200),
  created_at timestamptz not null default now()
);
create index if not exists team_task_events_task_idx on public.team_task_events (task_id, created_at);

-- ---------- "New activity" marks: when each person last opened a task ----------
create table if not exists public.team_task_seen (
  task_id uuid not null references public.team_tasks(id) on delete cascade,
  account_id uuid not null references public.accounts(id) on delete cascade,
  seen_at timestamptz not null default now(),
  primary key (task_id, account_id)
);
create index if not exists team_task_seen_account_idx on public.team_task_seen (account_id);

alter table public.team_projects enable row level security;
alter table public.team_lists enable row level security;
alter table public.team_task_assignees enable row level security;
alter table public.team_task_events enable row level security;
alter table public.team_task_seen enable row level security;
revoke all on public.team_projects, public.team_lists, public.team_task_assignees, public.team_task_events, public.team_task_seen
  from public, anon, authenticated;
revoke all on sequence public.team_task_events_id_seq from public, anon, authenticated;
grant select, insert, update, delete on public.team_projects, public.team_lists, public.team_task_assignees, public.team_task_events,
  public.team_task_seen to service_role;
grant usage on sequence public.team_task_events_id_seq to service_role;

-- ---------- Alerts: a "Team tasks" category for board members (not only admins) ----------
alter table public.notification_categories drop constraint if exists notification_categories_audience_check;
alter table public.notification_categories add constraint notification_categories_audience_check
  check (audience in ('everyone', 'staff', 'board'));

-- Who may get (and set) a category: everyone; staff = admins; board = admins + Team tasks members.
create or replace function public.notification_audience_ok(p_audience text, p_user uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select p_audience = 'everyone' or exists (
    select 1 from public.accounts a where a.id = p_user
       and (a.platform_role in ('admin', 'superadmin') or (p_audience = 'board' and a.team_tasks)))
$$;
revoke all on function public.notification_audience_ok(text, uuid) from public, anon, authenticated;
grant execute on function public.notification_audience_ok(text, uuid) to service_role;

insert into public.notification_categories (key, label, description, sort, default_level, min_level, own_switches, audience)
values ('tasks', 'Team tasks', 'Tasks given to you, comments and @mentions, steps and due dates on the Team tasks board.',
        115, 'all', 'off', false, 'board')
on conflict (key) do update set label = excluded.label, description = excluded.description, sort = excluded.sort,
  default_level = excluded.default_level, min_level = excluded.min_level, own_switches = excluded.own_switches,
  audience = excluded.audience;
update public.notification_kinds set category = 'tasks' where kind = 'task';
insert into public.notification_kinds (kind, category, legacy) values ('task', 'tasks', false)
on conflict (kind) do update set category = excluded.category, legacy = excluded.legacy;

-- Same as 202612030002 except the audience line, which now also lets board members get "board" categories.
create or replace function public.notify_people(p_kind text, p_users uuid[], p_actor uuid, p_title text, p_body text,
  p_link text, p_ref text default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare cat public.notification_categories; who text; u uuid; new_id uuid; alerts jsonb := '[]';
begin
  select c.* into cat from public.notification_kinds k join public.notification_categories c on c.key = k.category
   where k.kind = p_kind;
  if cat.key is null or cat.key = 'chat' then raise exception 'unknown_alert_kind'; end if;
  if coalesce(btrim(p_body), '') = '' then raise exception 'invalid_alert'; end if;
  if p_link is not null and (p_link !~ '^/[A-Za-z0-9]' or length(p_link) > 300) then p_link := null; end if;
  who := coalesce(nullif(btrim((select concat_ws(' ', a.first_name, a.last_name) from public.accounts a
                                 where a.id = p_actor)), ''), 'Stayblz');
  for u in
    select a.id from public.accounts a
     where a.id = any(coalesce(p_users, '{}')) and a.status = 'active' and a.id is distinct from p_actor
       and (cat.audience = 'everyone' or a.platform_role in ('admin', 'superadmin')
            or (cat.audience = 'board' and a.team_tasks))
     limit 500
  loop
    if public.notification_level(coalesce((select s.categories from public.notification_settings s where s.user_id = u),
                                          '{}'::jsonb), p_kind) = 'off' then continue; end if;
    if p_ref is not null and exists (select 1 from public.chat_alerts x where x.user_id = u and x.kind = p_kind and x.ref = p_ref)
      then continue; end if;
    insert into public.chat_alerts (user_id, kind, actor_id, actor_name, chat_title, body, link, ref)
    values (u, p_kind, p_actor, left(who, 120), left(nullif(btrim(replace(p_title, '{actor}', who)), ''), 120),
            left(btrim(replace(p_body, '{actor}', who)), 300), p_link, left(p_ref, 160))
    returning id into new_id;
    delete from public.chat_alerts where user_id = u and (created_at < now() - interval '30 days' or id in (
      select id from public.chat_alerts where user_id = u order by created_at desc offset 200));
    alerts := alerts || (select jsonb_build_array(public.chat_alert_out(x) || jsonb_build_object('userId', x.user_id))
                           from public.chat_alerts x where x.id = new_id);
  end loop;
  return jsonb_build_object('alerts', alerts, 'targets', public.chat_alert_targets(alerts));
end $$;

-- Same as 202612030002 except the audience line.
create or replace function public.notification_categories_for(p_user uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'key', c.key, 'label', c.label, 'description', c.description, 'default', c.default_level,
           'min', c.min_level, 'ownSwitches', c.own_switches,
           'level', case when exists (select 1 from public.notification_kinds k where k.category = c.key)
                      then public.notification_level(coalesce(s.categories, '{}'::jsonb),
                        (select k.kind from public.notification_kinds k where k.category = c.key order by k.kind limit 1))
                      else c.default_level end)
           order by c.sort, c.key), '[]')
  from public.notification_categories c
  left join public.notification_settings s on s.user_id = p_user
  where public.notification_audience_ok(c.audience, p_user)
$$;

notify pgrst, 'reload schema';
