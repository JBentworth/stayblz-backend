-- Removes catalog search and saved search alerts. Does not delete catalog pages, hips, or horses.
begin;

create or replace function public.racing_follow_set(p_user uuid, p_kind text, p_target uuid, p_on boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  if p_kind is null or p_kind not in ('horse', 'family', 'person') then raise exception 'invalid_kind'; end if;
  if p_on then
    if (p_kind = 'person' and not public.racing_person_public(p_target))
       or (p_kind <> 'person' and not public.racing_horse_public(p_target)) then
      raise exception 'unknown_target';
    end if;
    if not exists (select 1 from public.racing_follows where user_id = p_user and kind = p_kind
                     and coalesce(horse_id, person_id) = p_target) then
      if (select count(*) from public.racing_follows where user_id = p_user) >= 300 then
        raise exception 'too_many_follows';
      end if;
      insert into public.racing_follows (user_id, kind, horse_id, person_id)
      values (p_user, p_kind, case when p_kind <> 'person' then p_target end, case when p_kind = 'person' then p_target end)
      on conflict do nothing;
    end if;
  else
    delete from public.racing_follows where user_id = p_user and kind = p_kind and coalesce(horse_id, person_id) = p_target;
  end if;
  return public.racing_follow_state(p_user, p_target);
end $$;

delete from public.chat_alerts where kind = 'search';
delete from public.notification_kinds where kind = 'search';

drop table if exists public.search_alerts;
drop table if exists public.auction_catalog_search;

alter table public.auction_catalog_pages drop column if exists linked_horse_id;
alter table public.auction_catalog_pages drop column if exists id;

notify pgrst, 'reload schema';
commit;
