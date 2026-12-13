-- Catalog search index and saved search alerts. Apply after 202612130005_auction_catalog_pages.sql.
-- The API is the only reader. Browser roles have no grants.
begin;

alter table public.auction_catalog_pages
  add column if not exists id uuid default gen_random_uuid(),
  add column if not exists linked_horse_id uuid references public.racing_horses(id) on delete set null;

update public.auction_catalog_pages set id = gen_random_uuid() where id is null;
create unique index if not exists auction_catalog_pages_id on public.auction_catalog_pages (id);

create table if not exists public.auction_catalog_search (
  hip_id uuid primary key references public.auction_catalog_pages(hip_id) on delete cascade,
  registered_name text not null default '' check (length(registered_name) <= 80),
  title text not null default '' check (length(title) <= 80),
  sire text not null default '' check (length(sire) <= 80),
  dam text not null default '' check (length(dam) <= 80),
  damsire text not null default '' check (length(damsire) <= 80),
  sex text not null default '' check (length(sex) <= 20),
  foaling_year integer,
  sale_name text not null default '' check (length(sale_name) <= 160),
  sale_date date,
  hip text not null default '' check (hip = '' or hip ~ '^[0-9]{1,5}[A-Za-z]?$'),
  consignor text not null default '' check (length(consignor) <= 160),
  source text not null default '' check (length(source) <= 32),
  family_names text not null default '' check (length(family_names) <= 4000),
  identity_text text not null default '' check (length(identity_text) <= 2000),
  family_text text not null default '' check (length(family_text) <= 2000),
  horse_id uuid references public.racing_horses(id) on delete set null
);

create table if not exists public.search_alerts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.accounts(id) on delete cascade,
  normalized_query text not null check (length(normalized_query) between 2 and 80),
  created_at timestamptz not null default now(),
  notified_at timestamptz,
  unique (user_id, normalized_query)
);
create index if not exists search_alerts_query on public.search_alerts (normalized_query) where notified_at is null;

insert into public.notification_kinds (kind, category, legacy) values ('search', 'news', false)
on conflict (kind) do update set category = excluded.category;

-- A catalog stub has no published starts yet. Following it is still allowed.
create or replace function public.racing_follow_set(p_user uuid, p_kind text, p_target uuid, p_on boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  if p_kind is null or p_kind not in ('horse', 'family', 'person') then raise exception 'invalid_kind'; end if;
  if p_on then
    if (p_kind = 'person' and not public.racing_person_public(p_target))
       or (p_kind <> 'person' and not public.racing_horse_public(p_target)
           and not exists (select 1 from public.auction_catalog_pages p where p.linked_horse_id = p_target)) then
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

alter table public.auction_catalog_search enable row level security;
alter table public.search_alerts enable row level security;
revoke all on public.auction_catalog_search from public, anon, authenticated;
revoke all on public.search_alerts from public, anon, authenticated;
grant select, insert, update, delete on public.auction_catalog_search to service_role;
grant select, insert, update, delete on public.search_alerts to service_role;

notify pgrst, 'reload schema';
commit;
