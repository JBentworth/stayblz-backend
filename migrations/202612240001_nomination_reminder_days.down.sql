-- Restores the 14, 7, and 1 lead check. Rows that stored 2 or 0 lose those leads.
-- Sent day-of and 2-day rows are removed so the old step check can be put back.
begin;

update public.nomination_reminder_prefs
set days_before = coalesce(
  (select array_agg(day order by day desc) from unnest(days_before) as day where day in (1, 7, 14)),
  '{14,7,1}'::int[]
)
where exists (select 1 from unnest(days_before) as day where day in (0, 2));

delete from public.nomination_reminders_sent where step in ('d0', 'd2');

alter table public.nomination_reminder_prefs drop constraint if exists nomination_reminder_prefs_days_before_check;
alter table public.nomination_reminder_prefs
  add constraint nomination_reminder_prefs_check
  check (days_before <@ array[1, 7, 14]::int[] and cardinality(days_before) <= 3);

alter table public.nomination_reminders_sent drop constraint if exists nomination_reminders_sent_step_check;
alter table public.nomination_reminders_sent
  add constraint nomination_reminders_sent_step_check
  check (step in ('d14', 'd7', 'd1'));

notify pgrst, 'reload schema';
commit;
