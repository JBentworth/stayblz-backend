drop table if exists public.billing_charge_receipts;
alter table public.billing_charges drop constraint if exists billing_charges_markup_bps_check;
alter table public.billing_charges drop column if exists markup_bps;
alter table public.billing_charges drop column if exists cost_cents;

alter table public.barn_assistant_actions drop constraint if exists barn_assistant_actions_kind_check;
alter table public.barn_assistant_actions
  add constraint barn_assistant_actions_kind_check
  check (kind in (
    'send_reminders', 'send_invoice', 'create_invoice', 'bill_owners',
    'record_promise', 'save_schedule', 'send_nomination_reminders',
    'apply_setup', 'send_invites',
    'save_day_rate', 'set_horse_status', 'accrue_day_rates',
    'run_schedule'
  ));
