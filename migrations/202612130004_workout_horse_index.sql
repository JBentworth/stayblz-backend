-- Workout horse index. One unclaimed stub per normalized name and breed.
-- Does not change existing owner horses. Clip links gain an optional pointer at the stub.
begin;

create table if not exists public.workout_index_horses (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(btrim(name)) between 1 and 80),
  name_key text not null check (char_length(name_key) between 1 and 80),
  breed text not null default '' check (breed in ('', 'quarter_horse', 'thoroughbred', 'paint')),
  aliases text[] not null default '{}',
  source text not null default 'workout_ingest',
  status text not null default 'unclaimed' check (status in ('unclaimed', 'retired')),
  redirect_horse_id uuid references public.owner_horses(id) on delete set null,
  created_at timestamptz not null default now(),
  unique (name_key, breed)
);

alter table public.workout_clip_horses
  add column if not exists workout_index_horse_id uuid references public.workout_index_horses(id) on delete set null;

create table if not exists public.workout_index_reviews (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(btrim(name)) between 1 and 80),
  name_key text not null,
  breed text not null,
  near_name text not null,
  near_key text not null,
  status text not null default 'pending' check (status in ('pending', 'accepted', 'rejected')),
  created_at timestamptz not null default now(),
  unique (name_key, breed)
);

create table if not exists public.workout_index_follows (
  user_id uuid not null references public.accounts(id) on delete cascade,
  horse_id uuid not null references public.workout_index_horses(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (user_id, horse_id)
);

alter table public.workout_index_horses enable row level security;
alter table public.workout_index_follows enable row level security;
alter table public.workout_index_reviews enable row level security;
revoke all on public.workout_index_horses, public.workout_index_follows, public.workout_index_reviews from public, anon, authenticated;
grant select, insert, update, delete on public.workout_index_horses, public.workout_index_follows, public.workout_index_reviews to service_role;

notify pgrst, 'reload schema';
commit;
