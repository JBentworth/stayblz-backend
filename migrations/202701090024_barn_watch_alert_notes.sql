-- Barn Watch optional notes on every alert action.
-- Additive. Reuses barn_watch_alert_labels from 022. Deploy does not apply this file.
-- Until it is applied, notes stay in process memory and a restart loses them.

begin;

alter table public.barn_watch_alert_labels
  add column if not exists action text;

alter table public.barn_watch_alert_labels
  add column if not exists snapshot_ref text;

update public.barn_watch_alert_labels
  set action = 'false_alarm'
  where action is null;

alter table public.barn_watch_alert_labels
  alter column action set default 'false_alarm';

alter table public.barn_watch_alert_labels
  alter column action set not null;

alter table public.barn_watch_alert_labels
  alter column reason drop not null;

alter table public.barn_watch_alert_labels
  drop constraint if exists barn_watch_alert_labels_reason_check;

alter table public.barn_watch_alert_labels
  add constraint barn_watch_alert_labels_reason_check
  check (
    reason is null
    or reason in ('horse_standing', 'no_horse', 'people_in_stall', 'lighting_or_shadow', 'other')
  );

alter table public.barn_watch_alert_labels
  drop constraint if exists barn_watch_alert_labels_action_check;

alter table public.barn_watch_alert_labels
  add constraint barn_watch_alert_labels_action_check
  check (action in ('cleaning', 'normal', 'real', 'false_alarm'));

alter table public.barn_watch_alert_labels
  drop constraint if exists barn_watch_alert_labels_note_check;

alter table public.barn_watch_alert_labels
  add constraint barn_watch_alert_labels_note_check
  check (note is null or char_length(note) <= 500);

grant select, insert, update, delete on public.barn_watch_alert_labels to service_role;

notify pgrst, 'reload schema';

commit;
