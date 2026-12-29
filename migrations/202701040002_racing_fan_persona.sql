-- Racing Fan as a first-class community role and onboarding persona.
-- People who own no horses can finish setup with no barn and no horse.
-- NOT applied to production. Deploy does not apply this file.
-- Additive: existing roles stay valid. racing_fan is added to the allowed list.
begin;

create or replace function public.stayblz_community_roles() returns text[]
language sql immutable set search_path = '' as $$
  select array[
    'owner', 'syndicate', 'breeder', 'bloodstock',
    'trainer', 'assistant_trainer', 'jockey', 'apprentice', 'exercise_rider', 'jockey_agent',
    'staff', 'farrier', 'vet', 'equine_therapist',
    'official', 'track_staff',
    'handicapper', 'media',
    'fan', 'racing_fan', 'newcomer',
    'other'
  ]::text[]
$$;

create table if not exists public.onboarding_personas (
  user_id uuid primary key references public.accounts(id) on delete cascade,
  persona text not null check (persona in ('racing_fan', 'owner', 'trainer', 'breeder', 'other')),
  owns_horses boolean not null default false,
  needs_barn boolean not null default false,
  needs_horse_setup boolean not null default false,
  updated_at timestamptz not null default now()
);

alter table public.onboarding_personas enable row level security;
revoke all on public.onboarding_personas from public, anon, authenticated;
grant select, insert, update, delete on public.onboarding_personas to service_role;

revoke all on function public.stayblz_community_roles() from public, anon, authenticated;
grant execute on function public.stayblz_community_roles() to service_role;

notify pgrst, 'reload schema';
commit;
