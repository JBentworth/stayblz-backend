-- Removes monthly billing schedules and the run_schedule confirm kind.

begin;

drop table if exists public.barn_billing_schedules;

delete from public.barn_assistant_actions where kind = 'run_schedule';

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
    'record_promise', 'save_schedule', 'send_nomination_reminders'
  ));

notify pgrst, 'reload schema';
commit;
