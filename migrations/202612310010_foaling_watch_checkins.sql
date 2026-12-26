-- Foaling Watch photo check-ins, collar numbers, and mare photos.
-- Apply after 202612310001_reproduction.sql and 202612310006_reproduction_hybrid.sql.
-- Deploy does not apply this file. Safe to re-run. Adds columns and one table; removes no data.
-- RLS on, no browser grants, service role only (matches the other repro_* tables).
begin;

alter table public.repro_mares
  add column if not exists collar_number text,
  add column if not exists mare_photo_url text,
  add column if not exists foaling_watch_active boolean not null default false;

alter table public.repro_mares drop constraint if exists repro_mares_collar_number_check;
alter table public.repro_mares
  add constraint repro_mares_collar_number_check
  check (collar_number is null or char_length(collar_number) <= 40);

alter table public.repro_mares drop constraint if exists repro_mares_mare_photo_url_check;
alter table public.repro_mares
  add constraint repro_mares_mare_photo_url_check
  check (mare_photo_url is null or char_length(mare_photo_url) <= 500);

create index if not exists repro_mares_foaling_watch
  on public.repro_mares (stable_id, foaling_watch_active)
  where foaling_watch_active = true;

create table if not exists public.repro_foaling_checkins (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid not null references public.member_stables(id) on delete cascade,
  repro_mare_id uuid not null references public.repro_mares(id) on delete cascade,
  pregnancy_id uuid references public.repro_pregnancies(id) on delete set null,
  bag_photo_url text,
  mare_photo_url text,
  udder_stage text not null default 'flat'
    check (udder_stage in ('flat', 'filling', 'full', 'waxing_dripping')),
  location_status text not null default 'outside_pasture'
    check (location_status in ('outside_pasture', 'barn_paddock', 'foaling_stall')),
  tailhead_relaxed boolean not null default false,
  restless_or_sweating boolean not null default false,
  milk_dripping boolean not null default false,
  urgency_level text not null default 'normal'
    check (urgency_level in ('normal', 'watch', 'bring_inside', 'imminent')),
  notes text,
  checked_in_by uuid references auth.users(id) on delete set null,
  checked_in_by_name text,
  checked_in_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  constraint repro_foaling_checkins_bag_photo_url_check
    check (bag_photo_url is null or char_length(bag_photo_url) <= 500),
  constraint repro_foaling_checkins_mare_photo_url_check
    check (mare_photo_url is null or char_length(mare_photo_url) <= 500),
  constraint repro_foaling_checkins_notes_check
    check (notes is null or char_length(notes) <= 2000),
  constraint repro_foaling_checkins_checked_in_by_name_check
    check (checked_in_by_name is null or char_length(checked_in_by_name) <= 120)
);

create index if not exists repro_foaling_checkins_stable_checked
  on public.repro_foaling_checkins (stable_id, checked_in_at desc);
create index if not exists repro_foaling_checkins_mare_checked
  on public.repro_foaling_checkins (repro_mare_id, checked_in_at desc);
create index if not exists repro_foaling_checkins_pregnancy
  on public.repro_foaling_checkins (pregnancy_id)
  where pregnancy_id is not null;
create index if not exists repro_foaling_checkins_checked_in_by
  on public.repro_foaling_checkins (checked_in_by)
  where checked_in_by is not null;

alter table public.repro_foaling_checkins enable row level security;
revoke all on public.repro_foaling_checkins from public, anon, authenticated;
grant select, insert, update, delete on public.repro_foaling_checkins to service_role;

notify pgrst, 'reload schema';
commit;
