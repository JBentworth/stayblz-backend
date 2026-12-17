-- Reverses 202612260012_race_purse_and_claiming.sql. Restores the previous read and history functions, then drops the columns.
begin;

create or replace function public.racing_runner_json(rn public.racing_runners, p_results boolean) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'id', rn.id, 'program', rn.program_number, 'post', rn.post_position,
    'horse', (select public.racing_horse_json(h) from public.racing_horses h where h.id = rn.horse_id),
    'jockey', public.racing_person_ref(rn.jockey_id),
    'trainer', public.racing_person_ref(rn.trainer_id),
    'owner', public.racing_person_ref(rn.owner_id),
    'weight', rn.weight, 'medication', rn.medication, 'equipment', rn.equipment,
    'morningLine', rn.morning_line, 'scratched', rn.scratched, 'scratchReason', rn.scratch_reason)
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
    'field', (select count(*) from public.racing_runners x where x.race_id = r.id and not x.scratched))
  from public.racing_races r
  join public.racing_days d on d.id = r.day_id
  join public.racing_tracks t on t.id = d.track_id
  join public.racing_horses h on h.id = rn.horse_id
  where r.id = rn.race_id
$$;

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
begin
  if p_code not in ('gallops', 'harness') or p_date is null then
    raise exception 'formfav_history_save_day: bad day';
  end if;
  delete from public.formfav_races where code = p_code and race_date = p_date;
  for r in select * from jsonb_array_elements(case when jsonb_typeof(p_races) = 'array' then p_races else '[]'::jsonb end) loop
    insert into public.formfav_races (race_date, code, slug, track, country, race_number, race_name, race_class, distance, start_time, field_size)
    values (
      p_date, p_code, left(r ->> 'slug', 100), left(r ->> 'track', 120), r ->> 'country',
      case when r ->> 'number' ~ '^\d{1,3}$' then (r ->> 'number')::smallint end,
      left(r ->> 'name', 300), left(r ->> 'class', 300), left(r ->> 'distance', 40),
      case when r ->> 'startTime' ~ '^\d{4}-\d{2}-\d{2}T' then (r ->> 'startTime')::timestamptz end,
      case when r ->> 'fieldSize' ~ '^\d{1,3}$' then (r ->> 'fieldSize')::smallint end)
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
      insert into public.formfav_starts (race_id, horse_id, position, jockey_id, trainer_id)
      values (v_race, v_horse, case when x ->> 'position' ~ '^\d{1,3}$' then (x ->> 'position')::smallint end, v_jockey, v_trainer);
      n_runners := n_runners + 1;
    end loop;
  end loop;
  insert into public.formfav_history_days (code, race_date, races, runners, saved_at)
  values (p_code, p_date, n_races, n_runners, now())
  on conflict (code, race_date) do update set races = excluded.races, runners = excluded.runners, saved_at = excluded.saved_at;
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
        'jockey', j.name, 'trainer', t.name) order by r.race_date desc, r.start_time desc nulls last, r.race_number desc)
      from public.formfav_starts s
      join public.formfav_races r on r.id = s.race_id
      left join public.formfav_people j on j.id = s.jockey_id
      left join public.formfav_people t on t.id = s.trainer_id
      where s.horse_id = h.id and (p_before is null or r.race_date < p_before)), '[]'::jsonb)) end
  from (select 1) one left join public.formfav_horses h on h.horse_key = p_key
$$;

drop function if exists public.racing_feed_apply_money(jsonb);

alter table public.racing_races drop constraint if exists racing_races_claiming_price_check;
alter table public.racing_races
  drop column if exists claiming_price,
  drop column if exists claiming_price_min,
  drop column if exists claiming_price_max;

alter table public.racing_runners drop constraint if exists racing_runners_claiming_price_check;
alter table public.racing_runners drop column if exists claiming_price;

alter table public.formfav_races drop constraint if exists formfav_races_purse_check;
alter table public.formfav_races
  drop column if exists purse_amount,
  drop column if exists purse_currency,
  drop column if exists claiming_price,
  drop column if exists claiming_price_min,
  drop column if exists claiming_price_max;

alter table public.formfav_starts drop constraint if exists formfav_starts_claiming_price_check;
alter table public.formfav_starts drop column if exists claiming_price;

alter table public.formfav_history_days drop column if exists money_saved;

notify pgrst, 'reload schema';
commit;
