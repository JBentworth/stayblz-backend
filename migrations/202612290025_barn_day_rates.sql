-- Status-driven day-rate billing. Additive. Not applied by deploy.

begin;

create table if not exists public.barn_day_rates (
  stable_id uuid primary key,
  day_rate_cents bigint not null check (day_rate_cents > 0 and day_rate_cents <= 100000000),
  layup_rate_cents bigint check (layup_rate_cents is null or (layup_rate_cents >= 0 and layup_rate_cents <= 100000000)),
  updated_by uuid,
  updated_at timestamptz not null default now()
);

create table if not exists public.barn_horse_status_events (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid not null,
  horse_id uuid not null,
  status text not null check (status in ('in_barn', 'laid_up', 'shipped_out', 'claimed', 'sold', 'returned')),
  started_on date not null,
  created_by uuid,
  created_at timestamptz not null default now()
);

create index if not exists barn_horse_status_events_horse
  on public.barn_horse_status_events (stable_id, horse_id, started_on);

alter table public.barn_day_rates enable row level security;
alter table public.barn_horse_status_events enable row level security;
revoke all on public.barn_day_rates from public, anon, authenticated;
revoke all on public.barn_horse_status_events from public, anon, authenticated;
grant select, insert, update, delete on public.barn_day_rates to service_role;
grant select, insert, update, delete on public.barn_horse_status_events to service_role;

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
    'save_day_rate', 'set_horse_status', 'accrue_day_rates',
    'run_schedule'
  ));

notify pgrst, 'reload schema';
commit;
