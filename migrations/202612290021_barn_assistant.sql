-- Barn Office assistant. Additive. Not applied by deploy.
-- A person applies this by hand after FEATURE_BARN_ASSISTANT is reviewed.
-- Conversations, pending confirm cards, usage, and an append-only audit log.
-- Also widens paid_feature_consents so barn_assistant can sit beside the other Stayblz prices.

begin;

do $$
declare r record;
begin
  for r in
    select conname
    from pg_constraint
    where conrelid = 'public.paid_feature_consents'::regclass
      and contype = 'c'
      and pg_get_constraintdef(oid) ilike '%feature_key%'
  loop
    execute format('alter table public.paid_feature_consents drop constraint %I', r.conname);
  end loop;
end $$;

alter table public.paid_feature_consents
  add constraint paid_feature_consents_feature_key_check
  check (feature_key in (
    'sms', 'bank_link', 'ai_collections', 'postgrid_mail',
    'sale_shortlist_workbook', 'horse_web_lookup', 'barn_assistant'
  ));

create table if not exists public.barn_assistant_threads (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid not null,
  user_id uuid not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists barn_assistant_threads_stable
  on public.barn_assistant_threads (stable_id, updated_at desc);

create table if not exists public.barn_assistant_messages (
  id uuid primary key default gen_random_uuid(),
  thread_id uuid not null references public.barn_assistant_threads(id) on delete cascade,
  stable_id uuid not null,
  role text not null check (role in ('owner', 'assistant')),
  body text not null check (char_length(body) <= 4000),
  pending_action_id uuid,
  created_at timestamptz not null default now()
);

create index if not exists barn_assistant_messages_thread
  on public.barn_assistant_messages (thread_id, created_at);

create table if not exists public.barn_assistant_actions (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid not null,
  user_id uuid not null,
  thread_id uuid references public.barn_assistant_threads(id) on delete set null,
  kind text not null check (kind in (
    'send_reminders', 'send_invoice', 'create_invoice', 'bill_owners',
    'record_promise', 'save_schedule', 'send_nomination_reminders'
  )),
  status text not null default 'pending' check (status in ('pending', 'in_progress', 'confirmed', 'cancelled', 'expired', 'failed')),
  title text not null check (char_length(btrim(title)) between 1 and 160),
  summary text not null check (char_length(summary) <= 2000),
  payload jsonb not null default '{}'::jsonb,
  result jsonb,
  expires_at timestamptz not null,
  confirmed_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists barn_assistant_actions_stable
  on public.barn_assistant_actions (stable_id, created_at desc);

create table if not exists public.barn_assistant_audit (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid not null,
  user_id uuid,
  action_id uuid,
  kind text not null check (char_length(btrim(kind)) between 1 and 80),
  detail jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists barn_assistant_audit_stable
  on public.barn_assistant_audit (stable_id, created_at desc);

create table if not exists public.barn_assistant_usage (
  stable_id uuid not null,
  day date not null,
  turns integer not null default 0 check (turns >= 0),
  model_calls integer not null default 0 check (model_calls >= 0),
  primary key (stable_id, day)
);

alter table public.barn_assistant_threads enable row level security;
alter table public.barn_assistant_messages enable row level security;
alter table public.barn_assistant_actions enable row level security;
alter table public.barn_assistant_audit enable row level security;
alter table public.barn_assistant_usage enable row level security;

revoke all on public.barn_assistant_threads from public, anon, authenticated;
revoke all on public.barn_assistant_messages from public, anon, authenticated;
revoke all on public.barn_assistant_actions from public, anon, authenticated;
revoke all on public.barn_assistant_audit from public, anon, authenticated;
revoke all on public.barn_assistant_usage from public, anon, authenticated;

grant select, insert, update, delete on public.barn_assistant_threads to service_role;
grant select, insert, update, delete on public.barn_assistant_messages to service_role;
grant select, insert, update, delete on public.barn_assistant_actions to service_role;
grant select, insert on public.barn_assistant_audit to service_role;
grant select, insert, update on public.barn_assistant_usage to service_role;

notify pgrst, 'reload schema';
commit;
