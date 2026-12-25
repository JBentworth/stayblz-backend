-- Anna barn-setup drafts. Additive. Not applied by deploy.
-- Lets an owner leave and resume "Set up my barn with Anna".

begin;

create table if not exists public.barn_assistant_setup (
  stable_id uuid primary key,
  user_id uuid not null,
  step text not null default 'profile',
  draft jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

alter table public.barn_assistant_setup enable row level security;
revoke all on public.barn_assistant_setup from public, anon, authenticated;
grant select, insert, update, delete on public.barn_assistant_setup to service_role;

do $$
declare r record;
begin
  for r in
    select conname
    from pg_constraint
    where conrelid = 'public.barn_assistant_actions'::regclass
      and contype = 'c'
      and pg_get_constraintdef(oid) ilike '%kind%'
  loop
    execute format('alter table public.barn_assistant_actions drop constraint %I', r.conname);
  end loop;
end $$;

alter table public.barn_assistant_actions
  add constraint barn_assistant_actions_kind_check
  check (kind in (
    'send_reminders', 'send_invoice', 'create_invoice', 'bill_owners',
    'record_promise', 'save_schedule', 'send_nomination_reminders',
    'apply_setup', 'send_invites',
    'run_schedule'
  ));

notify pgrst, 'reload schema';
commit;
