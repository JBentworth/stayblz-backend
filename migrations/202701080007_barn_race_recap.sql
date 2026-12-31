-- Race-day owner recaps. Additive. Not applied by deploy.
-- Confirm saves the finish and notes, then start costs become unbilled charges.

begin;

create table if not exists public.barn_race_recaps (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid not null,
  horse_id uuid not null,
  race_date date not null,
  track text not null default '',
  finish text not null default '',
  notes text not null default '',
  photo_name text not null default '',
  start_costs jsonb not null default '[]'::jsonb,
  charge_ids jsonb not null default '[]'::jsonb,
  created_by uuid,
  created_at timestamptz not null default now()
);

create index if not exists barn_race_recaps_horse
  on public.barn_race_recaps (stable_id, horse_id, race_date);

alter table public.barn_race_recaps enable row level security;
revoke all on public.barn_race_recaps from public, anon, authenticated;
grant select, insert, update, delete on public.barn_race_recaps to service_role;

notify pgrst, 'reload schema';
commit;
