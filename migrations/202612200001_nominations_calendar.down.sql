-- Reverses 202612200001_nominations_calendar.sql.
-- Drops only the tables that file added. The nomination alert kind is removed only when no alert uses it.
begin;

alter table public.owner_horses
  drop column if exists cover_date,
  drop column if exists in_foal_to,
  drop column if exists state_bred;

drop table if exists public.nomination_owner_documents;
drop table if exists public.nomination_documents;
drop table if exists public.nomination_event_reminders_sent;
drop table if exists public.nomination_race_events;
drop table if exists public.nomination_reminders;
drop table if exists public.nomination_reminders_sent;
drop table if exists public.nomination_reminder_prefs;
drop table if exists public.horse_nomination_changes;
drop table if exists public.horse_nomination_payments;
drop table if exists public.horse_nominations;
drop table if exists public.nomination_import_staging;
drop table if exists public.nomination_corrections;
drop table if exists public.nomination_change_log;
drop table if exists public.nomination_deadline_sources;
drop table if exists public.nomination_deadlines;
drop table if exists public.nomination_race_regions;
drop table if exists public.nomination_races;
drop table if exists public.nomination_payees;
drop table if exists public.nomination_tracks;
drop table if exists public.nomination_regions;

do $$ begin
  if to_regclass('storage.buckets') is not null then
    delete from storage.buckets where id = 'nomination-documents';
  end if;
end $$;

delete from public.notification_kinds
 where kind = 'nomination'
   and not exists (select 1 from public.chat_alerts where kind = 'nomination');

notify pgrst, 'reload schema';
commit;
