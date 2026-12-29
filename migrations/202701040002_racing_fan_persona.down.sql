-- Restores the community role list without racing_fan and drops onboarding_personas.
-- Remaps racing_fan accounts to fan before the old check can reject them.
begin;

update public.accounts set racing_role = 'fan' where racing_role = 'racing_fan';
update public.accounts
  set community_roles = array_replace(community_roles, 'racing_fan', 'fan')
  where 'racing_fan' = any (community_roles);

drop table if exists public.onboarding_personas;

create or replace function public.stayblz_community_roles() returns text[]
language sql immutable set search_path = '' as $$
  select array[
    'owner', 'syndicate', 'breeder', 'bloodstock',
    'trainer', 'assistant_trainer', 'jockey', 'apprentice', 'exercise_rider', 'jockey_agent',
    'staff', 'farrier', 'vet', 'equine_therapist',
    'official', 'track_staff',
    'handicapper', 'media',
    'fan', 'newcomer',
    'other'
  ]::text[]
$$;

revoke all on function public.stayblz_community_roles() from public, anon, authenticated;
grant execute on function public.stayblz_community_roles() to service_role;

notify pgrst, 'reload schema';
commit;
