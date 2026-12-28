drop table if exists public.barn_horse_status_events;
drop table if exists public.barn_day_rates;

alter table public.barn_assistant_actions drop constraint if exists barn_assistant_actions_kind_check;
alter table public.barn_assistant_actions
  add constraint barn_assistant_actions_kind_check
  check (kind in (
    'send_reminders', 'send_invoice', 'create_invoice', 'bill_owners',
    'record_promise', 'save_schedule', 'send_nomination_reminders',
    'apply_setup', 'send_invites',
    'run_schedule'
  ));
