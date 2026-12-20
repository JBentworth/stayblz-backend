-- Additive. Not applied by deploy. Race briefing still answers if this table is missing.
-- Stores each Stayblz AI race briefing projection so it can be scored after official results.
-- Browser roles have no grants. The API uses the service role.

begin;

create table if not exists public.stayblz_ai_race_briefing_outcomes (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete set null,
  track_name text not null check (char_length(btrim(track_name)) between 1 and 80),
  race_date date not null,
  race_number integer not null check (race_number between 1 and 99),
  surface text check (surface is null or char_length(surface) <= 40),
  distance text check (distance is null or char_length(distance) <= 40),
  class_text text check (class_text is null or char_length(class_text) <= 300),
  projected_order jsonb not null default '[]'::jsonb check (jsonb_typeof(projected_order) = 'array'),
  top_pick_name text check (top_pick_name is null or char_length(top_pick_name) <= 80),
  top_pick_program text check (top_pick_program is null or char_length(top_pick_program) <= 8),
  key_angles jsonb not null default '[]'::jsonb check (jsonb_typeof(key_angles) = 'array'),
  official_order jsonb check (official_order is null or jsonb_typeof(official_order) = 'array'),
  top_pick_won boolean,
  top_pick_itm boolean,
  exacta_hit boolean,
  scored_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists stayblz_ai_race_briefing_outcomes_race
  on public.stayblz_ai_race_briefing_outcomes (race_date, track_name, race_number);
create index if not exists stayblz_ai_race_briefing_outcomes_unscored
  on public.stayblz_ai_race_briefing_outcomes (created_at desc)
  where scored_at is null;
create index if not exists stayblz_ai_race_briefing_outcomes_scored
  on public.stayblz_ai_race_briefing_outcomes (scored_at desc)
  where scored_at is not null;

alter table public.stayblz_ai_race_briefing_outcomes enable row level security;
revoke all on public.stayblz_ai_race_briefing_outcomes from public, anon, authenticated;
grant select, insert, update, delete on public.stayblz_ai_race_briefing_outcomes to service_role;

notify pgrst, 'reload schema';
commit;
