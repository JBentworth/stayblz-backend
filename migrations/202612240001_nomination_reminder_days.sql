-- Adds 2 days before and the day of the deadline to the allowed automatic reminder leads.
-- The column default stays 14, 7, and 1, so existing rows and new rows that do not choose are unchanged.
begin;

alter table public.nomination_reminder_prefs drop constraint if exists nomination_reminder_prefs_check;
alter table public.nomination_reminder_prefs drop constraint if exists nomination_reminder_prefs_days_before_check;
alter table public.nomination_reminder_prefs
  add constraint nomination_reminder_prefs_days_before_check
  check (days_before <@ array[0, 1, 2, 7, 14]::int[] and cardinality(days_before) <= 5);

alter table public.nomination_reminders_sent drop constraint if exists nomination_reminders_sent_step_check;
alter table public.nomination_reminders_sent
  add constraint nomination_reminders_sent_step_check
  check (step in ('d14', 'd7', 'd2', 'd1', 'd0'));

notify pgrst, 'reload schema';
commit;
