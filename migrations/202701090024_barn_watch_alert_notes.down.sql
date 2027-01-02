-- Reverses 202701090024. Drops the added columns and constraints.
-- Rows stay. Reason stays nullable and the 500-character note limit stays,
-- because restoring the original stricter constraints would fail while those rows exist.

alter table public.barn_watch_alert_labels
  drop constraint if exists barn_watch_alert_labels_action_check;

alter table public.barn_watch_alert_labels
  drop column if exists snapshot_ref;

alter table public.barn_watch_alert_labels
  drop column if exists action;

notify pgrst, 'reload schema';
