-- Drops only the two read indexes added by 202612280007_speed_read_indexes.sql.
drop index if exists public.racing_runners_horse_updated;
drop index if exists public.chat_alerts_unread;
