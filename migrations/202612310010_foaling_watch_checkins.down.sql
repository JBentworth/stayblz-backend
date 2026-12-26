-- Drops Foaling Watch photo check-ins and the mare collar/photo columns added by 202612310010.
-- Apply only after this API no longer writes those fields, and only with approval.
begin;

drop table if exists public.repro_foaling_checkins;

drop index if exists public.repro_mares_foaling_watch;

alter table public.repro_mares drop constraint if exists repro_mares_mare_photo_url_check;
alter table public.repro_mares drop constraint if exists repro_mares_collar_number_check;
alter table public.repro_mares
  drop column if exists foaling_watch_active,
  drop column if exists mare_photo_url,
  drop column if exists collar_number;

notify pgrst, 'reload schema';
commit;
