-- Read indexes for the bell and the dashboard. Additive. Not applied by deploy.
-- The unread count looks up one person's alerts that are still unread.
-- The dashboard looks up recent runners for the horses that person follows.

create index if not exists chat_alerts_unread
  on public.chat_alerts (user_id)
  where read_at is null;

create index if not exists racing_runners_horse_updated
  on public.racing_runners (horse_id, updated_at desc);
