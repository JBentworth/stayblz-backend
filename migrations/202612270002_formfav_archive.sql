-- Permanent FormFav copy. NOT applied to production. Apply after 202612270001_dashboard_growth_automation.sql.
-- Also after 202612260012_race_purse_and_claiming.sql, which owns the purse columns on formfav_races.
-- Safe to re-run. Adds tables and replaces formfav_history_prune with a no-op. It does not delete rows.
--
-- formfav_snapshots keeps every distinct FormFav body Stayblz fetched. The same endpoint, entity and
-- payload collapse to one row (payload_hash); a later change (entries, a scratch, a result) is a new row.
-- Seeing the same body again bumps last_seen_at and fetch_count.
--
-- The catalog tables are the current structured copy (meetings, races, entries, horses, people,
-- predictions, track bias, workouts when FormFav actually sent them). Upserts only: nothing here
-- prunes a past day. formfav_history_prune used to delete races older than a year; it now keeps them.
--
-- RLS on, no browser grants. The API service role is the only reader and writer. The API key is not stored.

begin;

create table if not exists public.formfav_snapshots (
  id bigint generated always as identity primary key,
  source_endpoint text not null check (char_length(source_endpoint) between 1 and 200),
  entity_key text not null check (char_length(entity_key) between 1 and 300),
  race_date date,
  payload_hash text not null check (payload_hash ~ '^[0-9a-f]{64}$'),
  payload jsonb not null,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  fetch_count integer not null default 1 check (fetch_count >= 1),
  unique (source_endpoint, entity_key, payload_hash)
);

create index if not exists formfav_snapshots_endpoint_entity on public.formfav_snapshots (source_endpoint, entity_key);
create index if not exists formfav_snapshots_race_date on public.formfav_snapshots (race_date);
create index if not exists formfav_snapshots_payload_hash on public.formfav_snapshots (payload_hash);

create table if not exists public.formfav_meetings (
  id bigint generated always as identity primary key,
  code text not null check (code in ('gallops', 'harness', 'greyhounds')),
  race_date date not null,
  slug text not null check (char_length(slug) between 1 and 100),
  timezone text not null default '' check (char_length(timezone) <= 64),
  country text check (country is null or char_length(country) between 2 and 8),
  track text check (track is null or char_length(track) <= 120),
  abandoned boolean,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  unique (code, race_date, slug, timezone)
);

create table if not exists public.formfav_cards (
  id bigint generated always as identity primary key,
  code text not null check (code in ('gallops', 'harness', 'greyhounds')),
  race_date date not null,
  slug text not null check (char_length(slug) between 1 and 100),
  race_number smallint not null check (race_number between 1 and 99),
  country text check (country is null or char_length(country) between 2 and 8),
  track text check (track is null or char_length(track) <= 120),
  race_name text check (race_name is null or char_length(race_name) <= 300),
  race_class text check (race_class is null or char_length(race_class) <= 300),
  distance text check (distance is null or char_length(distance) <= 40),
  condition text check (condition is null or char_length(condition) <= 80),
  conditions text check (conditions is null or char_length(conditions) <= 300),
  weather text check (weather is null or char_length(weather) <= 80),
  prize_money text check (prize_money is null or char_length(prize_money) <= 80),
  claiming text check (claiming is null or char_length(claiming) <= 80),
  timezone text check (timezone is null or char_length(timezone) <= 64),
  start_time timestamptz,
  abandoned boolean,
  status text check (status is null or char_length(status) <= 40),
  field_size smallint,
  dividends jsonb,
  track_bias jsonb,
  details jsonb not null default '{}'::jsonb,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  unique (code, race_date, slug, race_number)
);
create index if not exists formfav_cards_race_date on public.formfav_cards (race_date);
create index if not exists formfav_cards_slug on public.formfav_cards (slug, code);

create table if not exists public.formfav_entries (
  id bigint generated always as identity primary key,
  code text not null check (code in ('gallops', 'harness', 'greyhounds')),
  race_date date not null,
  slug text not null check (char_length(slug) between 1 and 100),
  race_number smallint not null check (race_number between 1 and 99),
  horse_key text not null check (char_length(horse_key) between 3 and 160),
  program smallint,
  horse_name text check (horse_name is null or char_length(horse_name) <= 120),
  jockey_name text check (jockey_name is null or char_length(jockey_name) <= 120),
  trainer_name text check (trainer_name is null or char_length(trainer_name) <= 120),
  barrier smallint,
  weight numeric,
  claim numeric,
  age smallint,
  sex text check (sex is null or char_length(sex) <= 40),
  sire text check (sire is null or char_length(sire) <= 120),
  dam text check (dam is null or char_length(dam) <= 120),
  scratched boolean,
  position smallint,
  margin text check (margin is null or char_length(margin) <= 40),
  starting_price numeric,
  form text check (form is null or char_length(form) <= 40),
  last20 text check (last20 is null or char_length(last20) <= 80),
  details jsonb not null default '{}'::jsonb,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  unique (code, race_date, slug, race_number, horse_key)
);
create index if not exists formfav_entries_horse on public.formfav_entries (horse_key);
create index if not exists formfav_entries_race_date on public.formfav_entries (race_date);

create table if not exists public.formfav_horse_profiles (
  horse_key text primary key check (char_length(horse_key) between 3 and 160),
  code text not null check (code in ('gallops', 'harness', 'greyhounds')),
  horse_name text not null check (char_length(horse_name) between 1 and 120),
  runner_id integer,
  sex text check (sex is null or char_length(sex) <= 40),
  sire text check (sire is null or char_length(sire) <= 120),
  dam text check (dam is null or char_length(dam) <= 120),
  country text check (country is null or char_length(country) between 2 and 8),
  career_prize text check (career_prize is null or char_length(career_prize) <= 80),
  last_date date,
  details jsonb not null default '{}'::jsonb,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now()
);

create table if not exists public.formfav_person_profiles (
  id bigint generated always as identity primary key,
  kind text not null check (kind in ('jockey', 'trainer')),
  person_key text not null check (char_length(person_key) between 1 and 160),
  race_code text not null default '' check (race_code in ('', 'gallops', 'harness', 'greyhounds')),
  name text not null check (char_length(name) between 1 and 120),
  stats jsonb,
  last_date date,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  unique (kind, person_key, race_code)
);

create table if not exists public.formfav_predictions (
  id bigint generated always as identity primary key,
  code text not null check (code in ('gallops', 'harness', 'greyhounds')),
  race_date date not null,
  slug text not null check (char_length(slug) between 1 and 100),
  race_number smallint not null check (race_number between 1 and 99),
  confidence text check (confidence is null or char_length(confidence) <= 40),
  model_version text check (model_version is null or char_length(model_version) <= 80),
  predicted_at timestamptz,
  runners jsonb not null default '[]'::jsonb,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  unique (code, race_date, slug, race_number)
);
create index if not exists formfav_predictions_race_date on public.formfav_predictions (race_date);

create table if not exists public.formfav_track_bias (
  id bigint generated always as identity primary key,
  track text not null check (char_length(track) between 1 and 120),
  race_code text not null default '' check (race_code in ('', 'gallops', 'harness', 'greyhounds')),
  country text not null default '' check (char_length(country) <= 8),
  distance_key text not null default '' check (char_length(distance_key) <= 40),
  window_days integer not null default 0 check (window_days between 0 and 3650),
  report jsonb not null,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  unique (track, race_code, country, distance_key, window_days)
);

create table if not exists public.formfav_workouts (
  id bigint generated always as identity primary key,
  source_endpoint text not null check (char_length(source_endpoint) between 1 and 200),
  horse_key text not null check (char_length(horse_key) between 3 and 160),
  horse_name text check (horse_name is null or char_length(horse_name) <= 120),
  work_key text not null check (char_length(work_key) between 1 and 200),
  work_date date,
  track text check (track is null or char_length(track) <= 120),
  detail jsonb not null default '{}'::jsonb,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  unique (source_endpoint, horse_key, work_key)
);
create index if not exists formfav_workouts_date on public.formfav_workouts (work_date);

-- One successful body. The same hash updates last_seen_at and fetch_count and leaves the first copy in place.
create or replace function public.formfav_snapshot_touch(
  p_endpoint text, p_entity_key text, p_race_date date, p_hash text, p_payload jsonb
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  n integer;
begin
  if p_endpoint is null or p_entity_key is null or p_hash is null or p_payload is null
     or p_hash !~ '^[0-9a-f]{64}$' or char_length(p_endpoint) > 200 or char_length(p_entity_key) > 300 then
    return jsonb_build_object('fetchCount', 0);
  end if;
  insert into public.formfav_snapshots (source_endpoint, entity_key, race_date, payload_hash, payload)
  values (p_endpoint, p_entity_key, p_race_date, p_hash, p_payload)
  on conflict (source_endpoint, entity_key, payload_hash) do update set
    last_seen_at = now(),
    fetch_count = public.formfav_snapshots.fetch_count + 1,
    race_date = coalesce(public.formfav_snapshots.race_date, excluded.race_date)
  returning fetch_count into n;
  return jsonb_build_object('fetchCount', n);
end $$;

-- Current structured rows from a fetch. Missing keys keep what was already stored. No deletes.
create or replace function public.formfav_catalog_upsert(p_doc jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  r jsonb;
  n_meetings integer := 0;
  n_races integer := 0;
  n_entries integer := 0;
  n_horses integer := 0;
  n_people integer := 0;
  n_predictions integer := 0;
  n_bias integer := 0;
  n_workouts integer := 0;
  v_code text;
  v_date date;
  v_slug text;
  v_num smallint;
  v_time timestamptz;
  v_pred timestamptz;
  v_abandoned boolean;
  v_scratched boolean;
  v_dividends jsonb;
  v_details jsonb;
  v_stats jsonb;
  v_runners jsonb;
  v_report jsonb;
begin
  if jsonb_typeof(p_doc) is distinct from 'object' then
    return jsonb_build_object('meetings', 0, 'races', 0, 'entries', 0, 'horses', 0, 'people', 0, 'predictions', 0, 'bias', 0, 'workouts', 0);
  end if;

  if jsonb_typeof(p_doc->'meetings') = 'array' then
    for r in select value from jsonb_array_elements(p_doc->'meetings') loop
      v_code := r->>'code';
      v_slug := left(r->>'slug', 100);
      if v_code not in ('gallops', 'harness', 'greyhounds') or r->>'raceDate' !~ '^\d{4}-\d{2}-\d{2}$' or coalesce(v_slug, '') = '' then
        continue;
      end if;
      v_date := (r->>'raceDate')::date;
      v_abandoned := case when jsonb_typeof(r->'abandoned') = 'boolean' then (r->>'abandoned')::boolean else null end;
      insert into public.formfav_meetings (code, race_date, slug, timezone, country, track, abandoned)
      values (
        v_code, v_date, v_slug, left(coalesce(r->>'timezone', ''), 64),
        nullif(left(r->>'country', 8), ''), nullif(left(r->>'track', 120), ''), v_abandoned)
      on conflict (code, race_date, slug, timezone) do update set
        country = coalesce(excluded.country, public.formfav_meetings.country),
        track = coalesce(excluded.track, public.formfav_meetings.track),
        abandoned = coalesce(excluded.abandoned, public.formfav_meetings.abandoned),
        last_seen_at = now();
      n_meetings := n_meetings + 1;
    end loop;
  end if;

  if jsonb_typeof(p_doc->'races') = 'array' then
    for r in select value from jsonb_array_elements(p_doc->'races') loop
      v_code := r->>'code';
      v_slug := left(r->>'slug', 100);
      if v_code not in ('gallops', 'harness', 'greyhounds') or r->>'raceDate' !~ '^\d{4}-\d{2}-\d{2}$'
         or coalesce(v_slug, '') = '' or r->>'number' !~ '^\d{1,2}$' then
        continue;
      end if;
      v_date := (r->>'raceDate')::date;
      v_num := (r->>'number')::smallint;
      if v_num < 1 or v_num > 99 then continue; end if;
      v_time := case when r->>'startTime' ~ '^\d{4}-\d{2}-\d{2}T' then (r->>'startTime')::timestamptz else null end;
      v_abandoned := case when jsonb_typeof(r->'abandoned') = 'boolean' then (r->>'abandoned')::boolean else null end;
      v_dividends := case when jsonb_typeof(r->'dividends') = 'array' then r->'dividends' else null end;
      v_details := case when jsonb_typeof(r->'details') = 'object' then r->'details' else '{}'::jsonb end;
      insert into public.formfav_cards (
        code, race_date, slug, race_number, country, track, race_name, race_class, distance, condition, conditions,
        weather, prize_money, claiming, timezone, start_time, abandoned, status, field_size, dividends, details)
      values (
        v_code, v_date, v_slug, v_num,
        nullif(left(r->>'country', 8), ''), nullif(left(r->>'track', 120), ''),
        nullif(left(r->>'name', 300), ''), nullif(left(r->>'class', 300), ''), nullif(left(r->>'distance', 40), ''),
        nullif(left(r->>'condition', 80), ''), nullif(left(r->>'conditions', 300), ''),
        nullif(left(r->>'weather', 80), ''), nullif(left(r->>'prizeMoney', 80), ''), nullif(left(r->>'claiming', 80), ''),
        nullif(left(r->>'timezone', 64), ''), v_time, v_abandoned, nullif(left(r->>'status', 40), ''),
        case when r->>'fieldSize' ~ '^\d{1,3}$' then (r->>'fieldSize')::smallint else null end,
        v_dividends, v_details)
      on conflict (code, race_date, slug, race_number) do update set
        country = coalesce(excluded.country, public.formfav_cards.country),
        track = coalesce(excluded.track, public.formfav_cards.track),
        race_name = coalesce(excluded.race_name, public.formfav_cards.race_name),
        race_class = coalesce(excluded.race_class, public.formfav_cards.race_class),
        distance = coalesce(excluded.distance, public.formfav_cards.distance),
        condition = coalesce(excluded.condition, public.formfav_cards.condition),
        conditions = coalesce(excluded.conditions, public.formfav_cards.conditions),
        weather = coalesce(excluded.weather, public.formfav_cards.weather),
        prize_money = coalesce(excluded.prize_money, public.formfav_cards.prize_money),
        claiming = coalesce(excluded.claiming, public.formfav_cards.claiming),
        timezone = coalesce(excluded.timezone, public.formfav_cards.timezone),
        start_time = coalesce(excluded.start_time, public.formfav_cards.start_time),
        abandoned = coalesce(excluded.abandoned, public.formfav_cards.abandoned),
        status = case
          when public.formfav_cards.status = 'final' and excluded.status is distinct from 'final' then public.formfav_cards.status
          else coalesce(excluded.status, public.formfav_cards.status) end,
        field_size = coalesce(excluded.field_size, public.formfav_cards.field_size),
        dividends = coalesce(excluded.dividends, public.formfav_cards.dividends),
        details = public.formfav_cards.details || excluded.details,
        last_seen_at = now();
      n_races := n_races + 1;
    end loop;
  end if;

  if jsonb_typeof(p_doc->'entries') = 'array' then
    for r in select value from jsonb_array_elements(p_doc->'entries') loop
      v_code := r->>'code';
      v_slug := left(r->>'slug', 100);
      if v_code not in ('gallops', 'harness', 'greyhounds') or r->>'raceDate' !~ '^\d{4}-\d{2}-\d{2}$'
         or coalesce(v_slug, '') = '' or r->>'number' !~ '^\d{1,2}$' or coalesce(r->>'horseKey', '') = '' then
        continue;
      end if;
      v_date := (r->>'raceDate')::date;
      v_num := (r->>'number')::smallint;
      if v_num < 1 or v_num > 99 then continue; end if;
      v_scratched := case when jsonb_typeof(r->'scratched') = 'boolean' then (r->>'scratched')::boolean else null end;
      v_details := case when jsonb_typeof(r->'details') = 'object' then r->'details' else '{}'::jsonb end;
      insert into public.formfav_entries (
        code, race_date, slug, race_number, horse_key, program, horse_name, jockey_name, trainer_name,
        barrier, weight, claim, age, sex, sire, dam, scratched, position, margin, starting_price, form, last20, details)
      values (
        v_code, v_date, v_slug, v_num, left(r->>'horseKey', 160),
        case when r->>'program' ~ '^\d{1,3}$' then (r->>'program')::smallint else null end,
        nullif(left(r->>'name', 120), ''), nullif(left(r->>'jockey', 120), ''), nullif(left(r->>'trainer', 120), ''),
        case when r->>'barrier' ~ '^\d{1,3}$' then (r->>'barrier')::smallint else null end,
        case when jsonb_typeof(r->'weight') = 'number' then (r->>'weight')::numeric else null end,
        case when jsonb_typeof(r->'claim') = 'number' then (r->>'claim')::numeric else null end,
        case when r->>'age' ~ '^\d{1,2}$' then (r->>'age')::smallint else null end,
        nullif(left(r->>'sex', 40), ''), nullif(left(r->>'sire', 120), ''), nullif(left(r->>'dam', 120), ''),
        v_scratched,
        case when r->>'position' ~ '^\d{1,3}$' then (r->>'position')::smallint else null end,
        nullif(left(r->>'margin', 40), ''),
        case when jsonb_typeof(r->'startingPrice') = 'number' then (r->>'startingPrice')::numeric else null end,
        nullif(left(r->>'form', 40), ''), nullif(left(r->>'last20', 80), ''), v_details)
      on conflict (code, race_date, slug, race_number, horse_key) do update set
        program = coalesce(excluded.program, public.formfav_entries.program),
        horse_name = coalesce(excluded.horse_name, public.formfav_entries.horse_name),
        jockey_name = coalesce(excluded.jockey_name, public.formfav_entries.jockey_name),
        trainer_name = coalesce(excluded.trainer_name, public.formfav_entries.trainer_name),
        barrier = coalesce(excluded.barrier, public.formfav_entries.barrier),
        weight = coalesce(excluded.weight, public.formfav_entries.weight),
        claim = coalesce(excluded.claim, public.formfav_entries.claim),
        age = coalesce(excluded.age, public.formfav_entries.age),
        sex = coalesce(excluded.sex, public.formfav_entries.sex),
        sire = coalesce(excluded.sire, public.formfav_entries.sire),
        dam = coalesce(excluded.dam, public.formfav_entries.dam),
        scratched = coalesce(excluded.scratched, public.formfav_entries.scratched),
        position = coalesce(excluded.position, public.formfav_entries.position),
        margin = coalesce(excluded.margin, public.formfav_entries.margin),
        starting_price = coalesce(excluded.starting_price, public.formfav_entries.starting_price),
        form = coalesce(excluded.form, public.formfav_entries.form),
        last20 = coalesce(excluded.last20, public.formfav_entries.last20),
        details = public.formfav_entries.details || excluded.details,
        last_seen_at = now();
      n_entries := n_entries + 1;
    end loop;
  end if;

  if jsonb_typeof(p_doc->'horses') = 'array' then
    for r in select value from jsonb_array_elements(p_doc->'horses') loop
      v_code := r->>'code';
      if v_code not in ('gallops', 'harness', 'greyhounds') or coalesce(r->>'horseKey', '') = '' or coalesce(r->>'name', '') = '' then
        continue;
      end if;
      v_date := case when r->>'lastDate' ~ '^\d{4}-\d{2}-\d{2}$' then (r->>'lastDate')::date else null end;
      v_details := case when jsonb_typeof(r->'details') = 'object' then r->'details' else '{}'::jsonb end;
      insert into public.formfav_horse_profiles (horse_key, code, horse_name, runner_id, sex, sire, dam, country, career_prize, last_date, details)
      values (
        left(r->>'horseKey', 160), v_code, left(r->>'name', 120),
        case when r->>'runnerId' ~ '^\d{1,9}$' then (r->>'runnerId')::integer else null end,
        nullif(left(r->>'sex', 40), ''), nullif(left(r->>'sire', 120), ''), nullif(left(r->>'dam', 120), ''),
        nullif(left(r->>'country', 8), ''), nullif(left(r->>'careerPrize', 80), ''), v_date, v_details)
      on conflict (horse_key) do update set
        horse_name = coalesce(excluded.horse_name, public.formfav_horse_profiles.horse_name),
        runner_id = coalesce(excluded.runner_id, public.formfav_horse_profiles.runner_id),
        sex = coalesce(excluded.sex, public.formfav_horse_profiles.sex),
        sire = coalesce(excluded.sire, public.formfav_horse_profiles.sire),
        dam = coalesce(excluded.dam, public.formfav_horse_profiles.dam),
        country = coalesce(excluded.country, public.formfav_horse_profiles.country),
        career_prize = coalesce(excluded.career_prize, public.formfav_horse_profiles.career_prize),
        last_date = case
          when excluded.last_date is null then public.formfav_horse_profiles.last_date
          when public.formfav_horse_profiles.last_date is null then excluded.last_date
          else greatest(public.formfav_horse_profiles.last_date, excluded.last_date) end,
        details = public.formfav_horse_profiles.details || excluded.details,
        last_seen_at = now();
      n_horses := n_horses + 1;
    end loop;
  end if;

  if jsonb_typeof(p_doc->'people') = 'array' then
    for r in select value from jsonb_array_elements(p_doc->'people') loop
      if r->>'kind' not in ('jockey', 'trainer') or coalesce(r->>'personKey', '') = '' or coalesce(r->>'name', '') = '' then
        continue;
      end if;
      if coalesce(r->>'raceCode', '') not in ('', 'gallops', 'harness', 'greyhounds') then continue; end if;
      v_date := case when r->>'lastDate' ~ '^\d{4}-\d{2}-\d{2}$' then (r->>'lastDate')::date else null end;
      v_stats := case when jsonb_typeof(r->'stats') = 'object' then r->'stats' else null end;
      insert into public.formfav_person_profiles (kind, person_key, race_code, name, stats, last_date)
      values (r->>'kind', left(r->>'personKey', 160), coalesce(r->>'raceCode', ''), left(r->>'name', 120), v_stats, v_date)
      on conflict (kind, person_key, race_code) do update set
        name = coalesce(excluded.name, public.formfav_person_profiles.name),
        stats = coalesce(excluded.stats, public.formfav_person_profiles.stats),
        last_date = case
          when excluded.last_date is null then public.formfav_person_profiles.last_date
          when public.formfav_person_profiles.last_date is null then excluded.last_date
          else greatest(public.formfav_person_profiles.last_date, excluded.last_date) end,
        last_seen_at = now();
      n_people := n_people + 1;
    end loop;
  end if;

  if jsonb_typeof(p_doc->'predictions') = 'array' then
    for r in select value from jsonb_array_elements(p_doc->'predictions') loop
      v_code := r->>'code';
      v_slug := left(r->>'slug', 100);
      if v_code not in ('gallops', 'harness', 'greyhounds') or r->>'raceDate' !~ '^\d{4}-\d{2}-\d{2}$'
         or coalesce(v_slug, '') = '' or r->>'number' !~ '^\d{1,2}$' then
        continue;
      end if;
      v_date := (r->>'raceDate')::date;
      v_num := (r->>'number')::smallint;
      if v_num < 1 or v_num > 99 then continue; end if;
      v_pred := case when r->>'predictedAt' ~ '^\d{4}-\d{2}-\d{2}T' then (r->>'predictedAt')::timestamptz else null end;
      v_runners := case when jsonb_typeof(r->'runners') = 'array' then r->'runners' else '[]'::jsonb end;
      insert into public.formfav_predictions (code, race_date, slug, race_number, confidence, model_version, predicted_at, runners)
      values (
        v_code, v_date, v_slug, v_num, nullif(left(r->>'confidence', 40), ''), nullif(left(r->>'modelVersion', 80), ''), v_pred, v_runners)
      on conflict (code, race_date, slug, race_number) do update set
        confidence = coalesce(excluded.confidence, public.formfav_predictions.confidence),
        model_version = coalesce(excluded.model_version, public.formfav_predictions.model_version),
        predicted_at = coalesce(excluded.predicted_at, public.formfav_predictions.predicted_at),
        runners = excluded.runners,
        last_seen_at = now();
      n_predictions := n_predictions + 1;
    end loop;
  end if;

  if jsonb_typeof(p_doc->'bias') = 'array' then
    for r in select value from jsonb_array_elements(p_doc->'bias') loop
      if coalesce(r->>'track', '') = '' or jsonb_typeof(r->'report') is distinct from 'object' then continue; end if;
      if coalesce(r->>'raceCode', '') not in ('', 'gallops', 'harness', 'greyhounds') then continue; end if;
      v_report := r->'report';
      insert into public.formfav_track_bias (track, race_code, country, distance_key, window_days, report)
      values (
        left(r->>'track', 120), coalesce(r->>'raceCode', ''), left(coalesce(r->>'country', ''), 8),
        left(coalesce(r->>'distance', ''), 40),
        case when r->>'windowDays' ~ '^\d{1,4}$' then least((r->>'windowDays')::integer, 3650) else 0 end,
        v_report)
      on conflict (track, race_code, country, distance_key, window_days) do update set
        report = excluded.report,
        last_seen_at = now();
      update public.formfav_cards set track_bias = v_report, last_seen_at = now()
      where slug = left(r->>'track', 100) and code = r->>'raceCode' and race_date >= current_date - 1
        and (coalesce(r->>'country', '') = '' or country = r->>'country' or country is null);
      n_bias := n_bias + 1;
    end loop;
  end if;

  if jsonb_typeof(p_doc->'workouts') = 'array' then
    for r in select value from jsonb_array_elements(p_doc->'workouts') loop
      if coalesce(r->>'horseKey', '') = '' or coalesce(r->>'workKey', '') = '' or coalesce(r->>'sourceEndpoint', '') = '' then
        continue;
      end if;
      v_date := case when r->>'workDate' ~ '^\d{4}-\d{2}-\d{2}$' then (r->>'workDate')::date else null end;
      v_details := case when jsonb_typeof(r->'detail') = 'object' then r->'detail' else '{}'::jsonb end;
      insert into public.formfav_workouts (source_endpoint, horse_key, horse_name, work_key, work_date, track, detail)
      values (
        left(r->>'sourceEndpoint', 200), left(r->>'horseKey', 160), nullif(left(r->>'name', 120), ''),
        left(r->>'workKey', 200), v_date, nullif(left(r->>'track', 120), ''), v_details)
      on conflict (source_endpoint, horse_key, work_key) do update set
        horse_name = coalesce(excluded.horse_name, public.formfav_workouts.horse_name),
        work_date = coalesce(excluded.work_date, public.formfav_workouts.work_date),
        track = coalesce(excluded.track, public.formfav_workouts.track),
        detail = public.formfav_workouts.detail || excluded.detail,
        last_seen_at = now();
      n_workouts := n_workouts + 1;
    end loop;
  end if;

  return jsonb_build_object(
    'meetings', n_meetings, 'races', n_races, 'entries', n_entries, 'horses', n_horses,
    'people', n_people, 'predictions', n_predictions, 'bias', n_bias, 'workouts', n_workouts);
end $$;

-- Kept so an older process that still calls this cannot wipe stored days. It deletes nothing.
create or replace function public.formfav_history_prune(p_keep_days int) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  return jsonb_build_object('races', 0, 'horses', 0, 'people', 0, 'cutoff', null, 'kept', true);
end $$;

do $$ declare t text; begin
  foreach t in array array[
    'formfav_snapshots', 'formfav_meetings', 'formfav_cards', 'formfav_entries',
    'formfav_horse_profiles', 'formfav_person_profiles', 'formfav_predictions',
    'formfav_track_bias', 'formfav_workouts'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
  end loop;
end $$;

do $$ declare s text; begin
  foreach s in array array[
    'formfav_snapshots_id_seq', 'formfav_meetings_id_seq', 'formfav_cards_id_seq', 'formfav_entries_id_seq',
    'formfav_person_profiles_id_seq', 'formfav_predictions_id_seq', 'formfav_track_bias_id_seq',
    'formfav_workouts_id_seq'] loop
    execute format('revoke all on sequence public.%I from public, anon, authenticated', s);
  end loop;
end $$;

do $$ declare f text; begin
  foreach f in array array[
    'formfav_snapshot_touch(text, text, date, text, jsonb)',
    'formfav_catalog_upsert(jsonb)',
    'formfav_history_prune(int)'] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end $$;

notify pgrst, 'reload schema';

commit;
