-- Configurable late fees. Additive. Not applied by deploy.
-- Fees are a separate invoice line. They are not a card surcharge.

begin;

create table if not exists public.barn_late_fee_rules (
  stable_id uuid primary key,
  kind text not null check (kind in ('flat', 'percent')),
  amount_cents bigint check (amount_cents is null or (amount_cents > 0 and amount_cents <= 100000000)),
  percent_bps integer check (percent_bps is null or (percent_bps > 0 and percent_bps <= 10000)),
  grace_days integer not null default 0 check (grace_days >= 0 and grace_days <= 90),
  standing_rule boolean not null default false,
  updated_by uuid,
  updated_at timestamptz not null default now(),
  check ((kind = 'flat' and amount_cents is not null) or (kind = 'percent' and percent_bps is not null))
);

create table if not exists public.barn_late_fee_applied (
  invoice_id uuid primary key,
  stable_id uuid not null,
  fee_invoice_id uuid not null,
  amount_cents bigint not null,
  created_at timestamptz not null default now()
);

alter table public.barn_late_fee_rules enable row level security;
alter table public.barn_late_fee_applied enable row level security;
revoke all on public.barn_late_fee_rules from public, anon, authenticated;
revoke all on public.barn_late_fee_applied from public, anon, authenticated;
grant select, insert, update, delete on public.barn_late_fee_rules to service_role;
grant select, insert, update, delete on public.barn_late_fee_applied to service_role;

do $$
declare r record;
begin
  for r in
    select conname from pg_constraint
    where conrelid = 'public.barn_assistant_actions'::regclass and contype = 'c' and pg_get_constraintdef(oid) ilike '%kind%'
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
    'save_pass_through', 'save_late_fee_rule', 'apply_late_fees',
    'run_schedule'
  ));

notify pgrst, 'reload schema';
commit;
