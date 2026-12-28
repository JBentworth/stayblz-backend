-- Recurring Barn Office billing schedules saved by Anna after the owner confirms.
-- Additive. Not applied by deploy.

begin;

create table if not exists public.barn_billing_schedules (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid not null,
  created_by uuid,
  day_of_month smallint not null check (day_of_month between 1 and 28),
  category text not null check (category in ('training', 'board', 'vet', 'farrier', 'transport', 'race_fees', 'jockey', 'supplies', 'breeding', 'sale', 'other')),
  description text not null check (char_length(btrim(description)) between 1 and 200),
  quantity numeric(10, 2) not null default 1 check (quantity > 0 and quantity <= 10000),
  unit_cents bigint not null check (unit_cents > 0 and unit_cents <= 100000000),
  send_invoices boolean not null default false,
  active boolean not null default true,
  last_run_on date,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists barn_billing_schedules_stable
  on public.barn_billing_schedules (stable_id, active, day_of_month);

alter table public.barn_billing_schedules enable row level security;
revoke all on public.barn_billing_schedules from public, anon, authenticated;
grant select, insert, update, delete on public.barn_billing_schedules to service_role;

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
    'record_promise', 'save_schedule', 'send_nomination_reminders', 'run_schedule'
  ));

notify pgrst, 'reload schema';
commit;
