-- Horse Racing Nation purse cache. NOT applied to production. Apply after 202612270002_formfav_archive.sql.
-- Safe to re-run. FormFav answers still work when this file has not been applied.
--
-- One row per HRN track and date. Today and later are refreshed by the API after 45 minutes.
-- A past date stays. When formfav_cards exists, a null prize or claiming cell on that FormFav
-- slug is filled from the same card. A value FormFav already stored is left alone.

begin;

create table if not exists public.hrn_race_days (
  track_slug text not null check (track_slug ~ '^[a-z0-9-]{2,80}$'),
  race_date date not null,
  country text not null default '' check (country = '' or country ~ '^[a-z]{2}$'),
  races jsonb not null,
  fetched_at timestamptz not null default now(),
  primary key (track_slug, race_date)
);

create or replace function public.hrn_money_load(p_slug text, p_date date) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v jsonb;
begin
  select jsonb_build_object('fetchedAt', fetched_at, 'country', country, 'races', races)
    into v
  from public.hrn_race_days
  where track_slug = p_slug and race_date = p_date;
  return v;
end $$;

create or replace function public.hrn_money_save(
  p_slug text, p_date date, p_country text, p_races jsonb, p_formfav_slug text
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_country text := case when p_country ~ '^[a-z]{2}$' then p_country else '' end;
  v_slug text := nullif(left(coalesce(p_formfav_slug, ''), 100), '');
begin
  if p_slug is null or p_slug !~ '^[a-z0-9-]{2,80}$' or p_date is null or jsonb_typeof(p_races) is distinct from 'array' then
    return jsonb_build_object('saved', false);
  end if;
  insert into public.hrn_race_days (track_slug, race_date, country, races, fetched_at)
  values (p_slug, p_date, v_country, p_races, now())
  on conflict (track_slug, race_date) do update set
    country = excluded.country,
    races = excluded.races,
    fetched_at = now();
  if v_slug is not null and v_slug ~ '^[a-z0-9-]{2,100}$' and to_regclass('public.formfav_cards') is not null then
    execute
      'update public.formfav_cards c set
         prize_money = coalesce(c.prize_money, nullif(left(item->>''purseAmount'', 80), '''')),
         claiming = coalesce(c.claiming, nullif(left(item->>''claiming'', 80), '''')),
         last_seen_at = now()
       from jsonb_array_elements($1) item
       where c.code = ''gallops''
         and c.race_date = $2
         and c.slug = $3
         and item->>''number'' ~ ''^[0-9]{1,2}$''
         and c.race_number = (item->>''number'')::smallint'
    using p_races, p_date, v_slug;
  end if;
  return jsonb_build_object('saved', true);
end $$;

alter table public.hrn_race_days enable row level security;
revoke all on public.hrn_race_days from public, anon, authenticated;
grant select, insert, update, delete on public.hrn_race_days to service_role;

revoke all on function public.hrn_money_load(text, date) from public, anon, authenticated;
revoke all on function public.hrn_money_save(text, date, text, jsonb, text) from public, anon, authenticated;
grant execute on function public.hrn_money_load(text, date) to service_role;
grant execute on function public.hrn_money_save(text, date, text, jsonb, text) to service_role;

notify pgrst, 'reload schema';

commit;
