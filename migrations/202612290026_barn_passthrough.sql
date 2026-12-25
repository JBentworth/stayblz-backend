-- Vet, farrier, and shipping pass-through receipts. Additive. Not applied by deploy.

begin;

alter table public.billing_charges
  add column if not exists cost_cents bigint,
  add column if not exists markup_bps integer not null default 0;

alter table public.billing_charges
  drop constraint if exists billing_charges_markup_bps_check;
alter table public.billing_charges
  add constraint billing_charges_markup_bps_check
  check (markup_bps >= 0 and markup_bps <= 10000);

create table if not exists public.billing_charge_receipts (
  charge_id uuid primary key references public.billing_charges(id) on delete cascade,
  stable_id uuid not null,
  file_name text not null check (char_length(btrim(file_name)) between 1 and 180),
  content_type text not null check (content_type in ('image/jpeg', 'image/png', 'image/webp', 'application/pdf')),
  bytes_base64 text not null,
  created_at timestamptz not null default now()
);

alter table public.billing_charge_receipts enable row level security;
revoke all on public.billing_charge_receipts from public, anon, authenticated;
grant select, insert, update, delete on public.billing_charge_receipts to service_role;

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
    'save_pass_through',
    'run_schedule'
  ));

notify pgrst, 'reload schema';
commit;
