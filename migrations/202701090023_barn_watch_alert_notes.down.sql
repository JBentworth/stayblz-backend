-- Reverses 202701090023. Leaves 022 barn_watch_alert_labels rows in place.
-- Non-false_alarm note rows are removed so reason can be required again.

delete from public.barn_watch_alert_labels
  where action is distinct from 'false_alarm' or reason is null;

alter table public.barn_watch_alert_labels
  drop constraint if exists barn_watch_alert_labels_note_check;

alter table public.barn_watch_alert_labels
  drop constraint if exists barn_watch_alert_labels_action_check;

alter table public.barn_watch_alert_labels
  drop constraint if exists barn_watch_alert_labels_reason_check;

alter table public.barn_watch_alert_labels
  add constraint barn_watch_alert_labels_reason_check
  check (reason in ('horse_standing', 'no_horse', 'people_in_stall', 'lighting_or_shadow', 'other'));

alter table public.barn_watch_alert_labels
  alter column reason set not null;

alter table public.barn_watch_alert_labels
  drop column if exists snapshot_ref;

alter table public.barn_watch_alert_labels
  drop column if exists action;

notify pgrst, 'reload schema';
