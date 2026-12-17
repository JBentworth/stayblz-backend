-- NOT applied to production. Apply after 202612260011_auction_house_contacts.sql. Safe to re-run.
--
-- Purse is already on racing_races (purse, currency). This adds the claiming price for a race and for each
-- runner, and the same facts on the FormFav history (which had neither). Nothing here invents a number:
-- the API writes null when the source did not publish one. A missing table or column is left for the
-- down migration; existing reads keep working until this file is applied.

begin;

alter table public.racing_races
  add column if not exists claiming_price integer,
  add column if not exists claiming_price_min integer,
  add column if not exists claiming_price_max integer;

alter table public.racing_races drop constraint if exists racing_races_claiming_price_check;
alter table public.racing_races
  add constraint racing_races_claiming_price_check check (
    (claiming_price is null or (claiming_price > 0 and claiming_price <= 2000000000))
    and (claiming_price_min is null or (claiming_price_min > 0 and claiming_price_min <= 2000000000))
    and (claiming_price_max is null or (claiming_price_max > 0 and claiming_price_max <= 2000000000))
    and (claiming_price_min is null or claiming_price_max is null or claiming_price_min <= claiming_price_max)
  );

alter table public.racing_runners
  add column if not exists claiming_price integer;
alter table public.racing_runners drop constraint if exists racing_runners_claiming_price_check;
alter table public.racing_runners
  add constraint racing_runners_claiming_price_check
  check (claiming_price is null or (claiming_price > 0 and claiming_price <= 2000000000));

alter table public.formfav_races
  add column if not exists purse_amount integer,
  add column if not exists purse_currency text,
  add column if not exists claiming_price integer,
  add column if not exists claiming_price_min integer,
  add column if not exists claiming_price_max integer;

alter table public.formfav_races drop constraint if exists formfav_races_purse_check;
alter table public.formfav_races
  add constraint formfav_races_purse_check check (
    (purse_amount is null or (purse_amount > 0 and purse_amount <= 2000000000))
    and (purse_currency is null or purse_currency ~ '^[A-Z]{3}$')
    and (claiming_price is null or (claiming_price > 0 and claiming_price <= 2000000000))
    and (claiming_price_min is null or (claiming_price_min > 0 and claiming_price_min <= 2000000000))
    and (claiming_price_max is null or (claiming_price_max > 0 and claiming_price_max <= 2000000000))
    and (claiming_price_min is null or claiming_price_max is null or claiming_price_min <= claiming_price_max)
  );

alter table public.formfav_starts
  add column if not exists claiming_price integer;
alter table public.formfav_starts drop constraint if exists formfav_starts_claiming_price_check;
alter table public.formfav_starts
  add constraint formfav_starts_claiming_price_check
  check (claiming_price is null or (claiming_price > 0 and claiming_price <= 2000000000));

alter table public.formfav_history_days
  add column if not exists money_saved boolean not null default false;

-- ===== Racing reads =====
create or replace function public.racing_runner_json(rn public.racing_runners, p_results boolean) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'id', rn.id, 'program', rn.program_number, 'post', rn.post_position,
    'horse', (select public.racing_horse_json(h) from public.racing_horses h where h.id = rn.horse_id),
    'jockey', public.racing_person_ref(rn.jockey_id),
    'trainer', public.racing_person_ref(rn.trainer_id),
    'owner', public.racing_person_ref(rn.owner_id),
    'weight', rn.weight, 'medication', rn.medication, 'equipment', rn.equipment,
    'morningLine', rn.morning_line, 'scratched', rn.scratched, 'scratchReason', rn.scratch_reason,
    'claimingPrice', rn.claiming_price)
  || case when p_results then jsonb_build_object('finish', rn.finish_position,
       'lengths', rn.beaten_lengths, 'odds', rn.final_odds, 'earnings', rn.earnings, 'comment', rn.comment)
     else '{}'::jsonb end
$$;

create or replace function public.racing_race_json(r public.racing_races, p_runners boolean, p_admin boolean) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'id', r.id, 'number', r.race_number, 'postTime', r.post_time, 'name', r.name, 'type', r.race_type,
    'grade', r.grade, 'breed', r.breed,
    'distance', public.racing_distance_label(r.distance_value, r.distance_unit),
    'distanceValue', r.distance_value, 'distanceUnit', r.distance_unit, 'surface', r.surface,
    'condition', r.track_condition, 'purse', r.purse, 'currency', r.currency, 'conditions', r.conditions,
    'claimingPrice', r.claiming_price, 'claimingPriceMin', r.claiming_price_min, 'claimingPriceMax', r.claiming_price_max,
    'status', r.status,
    'winningTime', case when r.status = 'official' or p_admin then r.winning_time else '' end,
    'payouts', case when r.status = 'official' or p_admin then r.payouts else '[]'::jsonb end,
    'footnotes', case when r.status = 'official' or p_admin then r.footnotes else '' end,
    'runnerCount', (select count(*) from public.racing_runners x where x.race_id = r.id and not x.scratched))
  || case when p_runners then jsonb_build_object('runners', coalesce((
       select jsonb_agg(public.racing_runner_json(x, r.status = 'official' or p_admin)
         order by case when r.status = 'official' then coalesce(x.finish_position, 99) else 0 end,
           x.scratched, x.post_position nulls last, x.program_number)
       from public.racing_runners x where x.race_id = r.id), '[]'::jsonb))
     else '{}'::jsonb end
$$;

create or replace function public.racing_start_json(rn public.racing_runners) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'runnerId', rn.id, 'raceId', r.id, 'dayId', d.id, 'date', d.race_date, 'track', t.name, 'trackCode', t.code,
    'race', r.race_number, 'raceName', r.name, 'type', r.race_type, 'grade', r.grade, 'status', r.status,
    'distance', public.racing_distance_label(r.distance_value, r.distance_unit), 'surface', r.surface,
    'horse', jsonb_build_object('id', h.id, 'name', h.name),
    'jockey', public.racing_person_ref(rn.jockey_id), 'trainer', public.racing_person_ref(rn.trainer_id),
    'owner', public.racing_person_ref(rn.owner_id), 'program', rn.program_number,
    'scratched', rn.scratched,
    'finish', case when r.status = 'official' then rn.finish_position end,
    'lengths', case when r.status = 'official' then rn.beaten_lengths end,
    'odds', case when r.status = 'official' then rn.final_odds end,
    'earnings', case when r.status = 'official' then rn.earnings end, 'currency', r.currency,
    'purse', r.purse,
    'claimingPrice', rn.claiming_price,
    'claimingPriceMin', r.claiming_price_min,
    'claimingPriceMax', r.claiming_price_max,
    'field', (select count(*) from public.racing_runners x where x.race_id = r.id and not x.scratched))
  from public.racing_races r
  join public.racing_days d on d.id = r.day_id
  join public.racing_tracks t on t.id = d.track_id
  join public.racing_horses h on h.id = rn.horse_id
  where r.id = rn.race_id
$$;

-- Writes purse (when the card has one) and claiming prices after racing_feed_import. A blank purse keeps the
-- value already stored. Claiming prices are whatever this card published, including null for a non-claimer.
create or replace function public.racing_feed_apply_money(p_card jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare
  trk public.racing_tracks;
  v_day public.racing_days;
  race jsonb;
  rn jsonb;
  v_race uuid;
  v_ref text;
begin
  if p_card is null or jsonb_typeof(p_card) <> 'object' then return; end if;
  v_ref := nullif(btrim(coalesce(p_card -> 'track' ->> 'ref', '')), '');
  if v_ref is not null then
    select * into trk from public.racing_tracks where source = p_card ->> 'source' and source_ref = v_ref limit 1;
  end if;
  if trk.id is null then
    select * into trk from public.racing_tracks where code = upper(coalesce(p_card -> 'track' ->> 'code', '')) limit 1;
  end if;
  if trk.id is null then return; end if;
  select * into v_day from public.racing_days
    where track_id = trk.id and race_date = nullif(p_card ->> 'date', '')::date;
  if v_day.id is null then return; end if;
  for race in select * from jsonb_array_elements(case when jsonb_typeof(p_card -> 'races') = 'array' then p_card -> 'races' else '[]'::jsonb end) loop
    select id into v_race from public.racing_races
      where day_id = v_day.id
        and (
          (nullif(race ->> 'ref', '') is not null and source_ref = race ->> 'ref')
          or (nullif(race ->> 'ref', '') is null and race_number = nullif(race ->> 'number', '')::int)
        )
      limit 1;
    if v_race is null then continue; end if;
    update public.racing_races set
      purse = coalesce(nullif(race ->> 'purse', '')::int, purse),
      currency = coalesce(nullif(race ->> 'currency', ''), currency),
      claiming_price = nullif(race ->> 'claimingPrice', '')::int,
      claiming_price_min = nullif(race ->> 'claimingPriceMin', '')::int,
      claiming_price_max = nullif(race ->> 'claimingPriceMax', '')::int,
      updated_at = now()
    where id = v_race;
    for rn in select * from jsonb_array_elements(case when jsonb_typeof(race -> 'runners') = 'array' then race -> 'runners' else '[]'::jsonb end) loop
      if coalesce(rn ->> 'program', '') = '' then continue; end if;
      update public.racing_runners set
        claiming_price = nullif(rn ->> 'claimingPrice', '')::int,
        updated_at = now()
      where race_id = v_race and program_number = upper(rn ->> 'program');
    end loop;
  end loop;
end $$;

revoke all on function public.racing_feed_apply_money(jsonb) from public, anon, authenticated;
grant execute on function public.racing_feed_apply_money(jsonb) to service_role;

-- ===== FormFav history =====
create or replace function public.formfav_history_save_day(p_code text, p_date date, p_races jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  r jsonb;
  x jsonb;
  v_race int;
  v_horse int;
  v_jockey int;
  v_trainer int;
  n_races int := 0;
  n_runners int := 0;
  v_races jsonb := case when jsonb_typeof(p_races) = 'array' then p_races else '[]'::jsonb end;
  v_money boolean;
begin
  if p_code not in ('gallops', 'harness') or p_date is null then
    raise exception 'formfav_history_save_day: bad day';
  end if;
  delete from public.formfav_races where code = p_code and race_date = p_date;
  for r in select * from jsonb_array_elements(v_races) loop
    insert into public.formfav_races (
      race_date, code, slug, track, country, race_number, race_name, race_class, distance, start_time, field_size,
      purse_amount, purse_currency, claiming_price, claiming_price_min, claiming_price_max)
    values (
      p_date, p_code, left(r ->> 'slug', 100), left(r ->> 'track', 120), r ->> 'country',
      case when r ->> 'number' ~ '^\d{1,3}$' then (r ->> 'number')::smallint end,
      left(r ->> 'name', 300), left(r ->> 'class', 300), left(r ->> 'distance', 40),
      case when r ->> 'startTime' ~ '^\d{4}-\d{2}-\d{2}T' then (r ->> 'startTime')::timestamptz end,
      case when r ->> 'fieldSize' ~ '^\d{1,3}$' then (r ->> 'fieldSize')::smallint end,
      case when r ->> 'purse' ~ '^[1-9]\d{0,9}$' and (r ->> 'purse')::numeric <= 2000000000 then (r ->> 'purse')::int end,
      case when r ->> 'purseCurrency' ~ '^[A-Z]{3}$' then r ->> 'purseCurrency' end,
      case when r ->> 'claimingPrice' ~ '^[1-9]\d{0,9}$' and (r ->> 'claimingPrice')::numeric <= 2000000000 then (r ->> 'claimingPrice')::int end,
      case when r ->> 'claimingPriceMin' ~ '^[1-9]\d{0,9}$' and (r ->> 'claimingPriceMin')::numeric <= 2000000000 then (r ->> 'claimingPriceMin')::int end,
      case when r ->> 'claimingPriceMax' ~ '^[1-9]\d{0,9}$' and (r ->> 'claimingPriceMax')::numeric <= 2000000000 then (r ->> 'claimingPriceMax')::int end)
    returning id into v_race;
    n_races := n_races + 1;
    for x in select * from jsonb_array_elements(case when jsonb_typeof(r -> 'runners') = 'array' then r -> 'runners' else '[]'::jsonb end) loop
      insert into public.formfav_horses (horse_key, code, horse_name, last_date)
      values (left(x ->> 'key', 120), p_code, left(x ->> 'name', 100), p_date)
      on conflict (horse_key) do update set
        horse_name = case when excluded.last_date >= public.formfav_horses.last_date then excluded.horse_name else public.formfav_horses.horse_name end,
        last_date = greatest(public.formfav_horses.last_date, excluded.last_date)
      returning id into v_horse;
      v_jockey := null;
      v_trainer := null;
      if coalesce(x ->> 'jockeyKey', '') <> '' then
        insert into public.formfav_people (kind, person_key, name, last_date)
        values ('jockey', left(x ->> 'jockeyKey', 120), left(x ->> 'jockey', 100), p_date)
        on conflict (kind, person_key) do update set
          name = case when excluded.last_date >= public.formfav_people.last_date then excluded.name else public.formfav_people.name end,
          last_date = greatest(public.formfav_people.last_date, excluded.last_date)
        returning id into v_jockey;
      end if;
      if coalesce(x ->> 'trainerKey', '') <> '' then
        insert into public.formfav_people (kind, person_key, name, last_date)
        values ('trainer', left(x ->> 'trainerKey', 120), left(x ->> 'trainer', 100), p_date)
        on conflict (kind, person_key) do update set
          name = case when excluded.last_date >= public.formfav_people.last_date then excluded.name else public.formfav_people.name end,
          last_date = greatest(public.formfav_people.last_date, excluded.last_date)
        returning id into v_trainer;
      end if;
      insert into public.formfav_starts (race_id, horse_id, position, jockey_id, trainer_id, claiming_price)
      values (
        v_race, v_horse,
        case when x ->> 'position' ~ '^\d{1,3}$' then (x ->> 'position')::smallint end,
        v_jockey, v_trainer,
        case when x ->> 'claimingPrice' ~ '^[1-9]\d{0,9}$' and (x ->> 'claimingPrice')::numeric <= 2000000000 then (x ->> 'claimingPrice')::int end);
      n_runners := n_runners + 1;
    end loop;
  end loop;
  v_money := true;
  if jsonb_array_length(v_races) > 0 then
    select bool_and(coalesce(item ->> 'purseSeen', '') = 'true') into v_money from jsonb_array_elements(v_races) item;
  end if;
  insert into public.formfav_history_days (code, race_date, races, runners, saved_at, money_saved)
  values (p_code, p_date, n_races, n_runners, now(), v_money)
  on conflict (code, race_date) do update set
    races = excluded.races, runners = excluded.runners, saved_at = excluded.saved_at, money_saved = excluded.money_saved;
  return jsonb_build_object('races', n_races, 'runners', n_runners);
end $$;

create or replace function public.formfav_history_horse(p_key text, p_before date) returns jsonb
language sql stable security definer set search_path = '' as $$
  select case when h.id is null then null else jsonb_build_object(
    'key', h.horse_key, 'name', h.horse_name, 'code', h.code, 'lastDate', h.last_date,
    'starts', coalesce((
      select jsonb_agg(jsonb_build_object(
        'date', r.race_date, 'code', r.code, 'track', r.track, 'slug', r.slug, 'country', r.country,
        'raceNumber', r.race_number, 'raceName', r.race_name, 'raceClass', r.race_class, 'distance', r.distance,
        'startTime', r.start_time, 'position', s.position, 'fieldSize', r.field_size,
        'jockey', j.name, 'trainer', t.name,
        'purse', r.purse_amount, 'purseCurrency', r.purse_currency,
        'claimingPrice', s.claiming_price, 'claimingPriceMin', r.claiming_price_min, 'claimingPriceMax', r.claiming_price_max)
        order by r.race_date desc, r.start_time desc nulls last, r.race_number desc)
      from public.formfav_starts s
      join public.formfav_races r on r.id = s.race_id
      left join public.formfav_people j on j.id = s.jockey_id
      left join public.formfav_people t on t.id = s.trainer_id
      where s.horse_id = h.id and (p_before is null or r.race_date < p_before)), '[]'::jsonb)) end
  from (select 1) one left join public.formfav_horses h on h.horse_key = p_key
$$;

notify pgrst, 'reload schema';
commit;
