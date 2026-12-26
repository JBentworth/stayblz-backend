drop table if exists public.barn_late_fee_applied;
drop table if exists public.barn_late_fee_rules;

alter table public.barn_assistant_actions drop constraint if exists barn_assistant_actions_kind_check;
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
