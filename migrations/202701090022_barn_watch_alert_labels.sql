-- Barn Watch false-alarm labels for detector backtesting.
-- Additive. Independent of 017 and reserved 018, 019, 020, and 021. Deploy does not apply this file.
-- Until it is applied, labels stay in process memory and a restart loses them.

begin;

create table if not exists public.barn_watch_alert_labels (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null,
  stable_id uuid not null,
  camera_id text not null,
  event_type text not null,
  reason text not null check (
    reason in ('horse_standing', 'no_horse', 'people_in_stall', 'lighting_or_shadow', 'other')
  ),
  note text,
  user_id uuid not null,
  labeled_at timestamptz not null default now(),
  has_snapshot boolean not null default false
);

create index if not exists barn_watch_alert_labels_barn_labeled
  on public.barn_watch_alert_labels (stable_id, labeled_at desc);

create index if not exists barn_watch_alert_labels_event
  on public.barn_watch_alert_labels (event_id, labeled_at desc);

alter table public.barn_watch_alert_labels enable row level security;
revoke all on public.barn_watch_alert_labels from public, anon, authenticated;
grant select, insert, update, delete on public.barn_watch_alert_labels to service_role;

notify pgrst, 'reload schema';

commit;
