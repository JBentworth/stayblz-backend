-- LOCAL until a release is approved. Apply after 202612310003_barn_office_read_indexes.sql
-- (and 202612310004 if that file is added later). Additive indexes and faster read
-- functions for the remaining slow public and signed-in routes. The API already
-- serves the same answers from table reads before this file is applied.
-- Safe to re-run. Removes no data.

begin;

create index if not exists racing_days_public_date
  on public.racing_days (race_date, status, published_at);

create index if not exists racing_races_day_status
  on public.racing_races (day_id, status, race_number);

create index if not exists racing_races_status_type
  on public.racing_races (status, race_type);

create index if not exists racing_runners_race_active
  on public.racing_runners (race_id)
  where not scratched;

create index if not exists racing_workouts_published_date
  on public.racing_workouts (work_date desc)
  where status = 'published';

create index if not exists racing_horses_sire_key
  on public.racing_horses (public.stallion_key(sire))
  where sire <> '';

create index if not exists stallions_published_breed_region
  on public.stallions (status, breed, region)
  where status = 'published';

create index if not exists stallion_saves_stallion
  on public.stallion_saves (stallion_id);

create index if not exists stallion_views_stallion_day
  on public.stallion_views (stallion_id, day);

create index if not exists stallion_files_stallion_kind
  on public.stallion_files (stallion_id, kind, position);

create index if not exists nomination_race_events_race_status
  on public.nomination_race_events (race_id, status);

create index if not exists horse_nominations_horse
  on public.horse_nominations (horse_id);

create index if not exists chat_folders_user_position
  on public.chat_folders (user_id, position, created_at);

create index if not exists personal_messages_sender_attachment
  on public.personal_messages (sender_id)
  where attachment is not null and not forwarded and deleted_at is null;

create index if not exists member_messages_sender_attachment
  on public.member_messages (sender_id)
  where attachment is not null and not forwarded and deleted_at is null;

create index if not exists billing_invoices_account_status
  on public.billing_invoices (account_id, status, issuer);

create index if not exists billing_methods_account_status
  on public.billing_methods (account_id, status, provider, test);

do $$
begin
  if to_regclass('public.user_billing_consents') is not null then
    create index if not exists user_billing_consents_user_accepted
      on public.user_billing_consents (user_id, accepted_at desc);
  end if;
end $$;

create index if not exists owner_horse_images_horse
  on public.owner_horse_images (horse_id);

create index if not exists marketplace_files_listing
  on public.marketplace_files (listing_id);

-- Join published days instead of calling racing_day_public on every runner row.
create or replace function public.racing_leaders(p_role text, p_year integer, p_breed text, p_limit integer) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare result jsonb; lim integer := least(greatest(coalesce(p_limit, 25), 1), 100);
begin
  if p_role not in ('jockey', 'trainer', 'owner', 'horse') then raise exception 'invalid_role'; end if;
  with starts as (
    select case p_role when 'jockey' then rn.jockey_id when 'trainer' then rn.trainer_id
        when 'owner' then rn.owner_id else rn.horse_id end who,
      rn.finish_position f, coalesce(rn.earnings, 0) e, case when rn.earnings is not null then r.currency end c
    from public.racing_runners rn
    join public.racing_races r on r.id = rn.race_id
    join public.racing_days d on d.id = r.day_id
    where d.status = 'published' and d.published_at <= now()
      and r.status = 'official' and not rn.scratched
      and (p_year is null or d.race_date >= make_date(p_year, 1, 1) and d.race_date < make_date(p_year + 1, 1, 1))
      and (p_breed is null or r.breed = p_breed)
  ), agg as (
    select who, count(*) starts, count(*) filter (where f = 1) wins, count(*) filter (where f = 2) places,
      count(*) filter (where f = 3) shows, sum(e) earnings,
      case when count(distinct c) > 1 then null else coalesce(min(c), 'USD') end currency
    from starts where who is not null group by who
  ), ranked as (
    select a.*, coalesce(p.name, h.name) as who_name from agg a
    left join public.racing_people p on p.id = a.who left join public.racing_horses h on h.id = a.who
    order by a.wins desc, a.earnings desc, a.places desc, a.shows desc, who_name limit lim
  )
  select coalesce(jsonb_agg(jsonb_build_object('id', a.who, 'name', a.who_name, 'starts', a.starts,
      'wins', a.wins, 'places', a.places, 'shows', a.shows, 'earnings', a.earnings, 'currency', a.currency,
      'winPct', round(100.0 * a.wins / a.starts))
    order by a.wins desc, a.earnings desc, a.places desc, a.shows desc, a.who_name), '[]'::jsonb)
  into result from ranked a;
  return result;
end $$;

-- Count public offspring once per sire key, instead of scanning racing_horses per stallion.
create or replace function public.stallion_horses(p_sire text, p_damsire text) returns uuid[]
language plpgsql stable security definer set search_path = '' as $$
declare a text := public.stallion_key(p_sire); b text := public.stallion_key(p_damsire); ids uuid[];
begin
  if a <> '' and b <> '' then
    select array_agg(h.id) into ids
    from public.racing_horses h
    where h.sire <> '' and public.stallion_key(h.sire) = a
      and h.dam_sire <> '' and public.stallion_key(h.dam_sire) = b
      and public.racing_horse_public(h.id);
  elsif a <> '' then
    select array_agg(h.id) into ids
    from public.racing_horses h
    join (
      select distinct rn.horse_id as id
      from public.racing_runners rn
      join public.racing_races r on r.id = rn.race_id
      join public.racing_days d on d.id = r.day_id
      where d.status = 'published' and d.published_at <= now()
      union
      select w.horse_id from public.racing_workouts w
      where w.status = 'published' and w.published_at <= now()
    ) pub on pub.id = h.id
    where h.sire <> '' and public.stallion_key(h.sire) = a;
  elsif b <> '' then
    select array_agg(h.id) into ids
    from public.racing_horses h
    where h.dam_sire <> '' and public.stallion_key(h.dam_sire) = b
      and public.racing_horse_public(h.id);
  end if;
  return coalesce(ids, '{}');
end $$;

revoke all on function public.racing_leaders(text, integer, text, integer) from public, anon, authenticated, service_role;
grant execute on function public.racing_leaders(text, integer, text, integer) to service_role;
revoke all on function public.stallion_horses(text, text) from public, anon, authenticated, service_role;
grant execute on function public.stallion_horses(text, text) to service_role;

notify pgrst, 'reload schema';
commit;
