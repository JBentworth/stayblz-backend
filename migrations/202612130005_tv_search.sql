-- TV search. Trigram indexes so a spaced or punctuated query still finds the horse.
-- Does not create workout-horse stubs. That table is read only when it already exists.
-- Not applied until Jason approves it.
begin;

create schema if not exists extensions;
create extension if not exists pg_trgm schema extensions;

create or replace function public.tv_search_key(p text) returns text
language sql immutable strict
as $$ select regexp_replace(lower(p), '[^a-z0-9]+', '', 'g') $$;

-- Split a listing on "&". Also split on "and" when the line is long enough that "and" is a joiner
-- ("Leaving London and Hendry") and not the middle of a three-word name ("Gunz And Roses").
create or replace function public.tv_horse_names(raw text) returns text[]
language sql immutable
as $$
  select coalesce(array_agg(name order by ord), '{}'::text[])
  from (
    select ord, btrim(regexp_replace(regexp_replace(regexp_replace(
      part, '\(\s*(middle|outside|inside|rail|post)\s*\)', '', 'gi'),
      ':\d+(\.\d+)?', '', 'g'),
      '\(\s*paint\s*\)', '', 'gi')) as name
    from unnest(regexp_split_to_array(
      case
        when array_length(regexp_split_to_array(btrim(coalesce(raw, '')), '\s+'), 1) >= 4
          then regexp_replace(coalesce(raw, ''), '\s+[Aa][Nn][Dd]\s+', ' & ', 'g')
        else coalesce(raw, '')
      end,
      '\s*&\s*'
    )) with ordinality as parts(part, ord)
  ) cleaned
  where name <> ''
$$;

create index if not exists owner_horses_name_trgm
  on public.owner_horses using gin (public.tv_search_key(name) extensions.gin_trgm_ops);
create index if not exists workout_clips_horse_trgm
  on public.workout_clips using gin (public.tv_search_key(horse_name) extensions.gin_trgm_ops);
create index if not exists workout_clips_track_trgm
  on public.workout_clips using gin (public.tv_search_key(track) extensions.gin_trgm_ops);
create index if not exists workout_clips_title_trgm
  on public.workout_clips using gin (public.tv_search_key(title) extensions.gin_trgm_ops);
create index if not exists workout_clip_horses_name_trgm
  on public.workout_clip_horses using gin (public.tv_search_key(horse_name) extensions.gin_trgm_ops);

create or replace function public.tv_search_catalog(p_query text, p_limit int)
returns jsonb
language plpgsql
stable
set search_path = public, extensions
as $$
declare
  qk text := public.tv_search_key(left(coalesce(p_query, ''), 80));
  lim int := least(greatest(coalesce(p_limit, 8), 1), 25);
  horses jsonb := '[]'::jsonb;
  stubs jsonb := '[]'::jsonb;
  workouts jsonb := '[]'::jsonb;
  replays jsonb := '[]'::jsonb;
  sales jsonb := '[]'::jsonb;
  auction_table text;
  auction_column text;
begin
  if length(qk) < 2 then
    return jsonb_build_object('horses', horses, 'workouts', workouts, 'replays', replays, 'sales', sales);
  end if;

  select coalesce(jsonb_agg(to_jsonb(s) order by s.score desc, s.name), '[]'::jsonb) into horses
  from (
    select h.id::text as id, h.name, h.breed, true as claimed,
      (select count(*)::int from public.workout_clip_horses l where l.owner_horse_id = h.id) as "clipCount",
      'stayblz' as source,
      case
        when public.tv_search_key(h.name) = qk then 1
        when public.tv_search_key(h.name) like '%' || qk || '%' then 0.8
        else extensions.similarity(public.tv_search_key(h.name), qk)
      end as score
    from public.owner_horses h
    where public.tv_search_key(h.name) like '%' || qk || '%'
       or extensions.similarity(public.tv_search_key(h.name), qk) >= 0.4
    order by score desc, h.name
    limit lim
  ) s;

  if to_regclass('public.workout_index_horses') is not null then
    begin
      execute $sql$
        select coalesce(jsonb_agg(to_jsonb(s) order by s.score desc, s.name), '[]'::jsonb)
        from (
          select w.id::text as id, w.name, w.breed, (w.status = 'retired') as claimed,
            (select count(*)::int from public.workout_clip_horses l
              where public.tv_search_key(l.horse_name) = public.tv_search_key(w.name)) as "clipCount",
            'stub' as source,
            case
              when public.tv_search_key(w.name) = $1 then 1
              when public.tv_search_key(w.name) like '%' || $1 || '%' then 0.8
              else extensions.similarity(public.tv_search_key(w.name), $1)
            end as score
          from public.workout_index_horses w
          where not exists (
              select 1 from public.owner_horses h
              where public.tv_search_key(h.name) = public.tv_search_key(w.name)
            )
            and (
              public.tv_search_key(w.name) like '%' || $1 || '%'
              or extensions.similarity(public.tv_search_key(w.name), $1) >= 0.4
            )
          order by score desc, w.name
          limit $2
        ) s
      $sql$ into stubs using qk, lim;
    exception
      when undefined_table or undefined_column then
        stubs := '[]'::jsonb;
    end;
    select coalesce(jsonb_agg(item order by (item->>'score')::numeric desc, item->>'name'), '[]'::jsonb)
      into horses
    from (
      select item
      from jsonb_array_elements(horses || coalesce(stubs, '[]'::jsonb)) item
      order by (item->>'score')::numeric desc, item->>'name'
      limit lim
    ) picked;
  end if;

  for stubs in
    select to_jsonb(s) from (
      select public.tv_search_key(part) as key,
        (array_agg(part order by length(part), part))[1] as name,
        count(distinct clip_id)::int as clips,
        max(score) as score
      from (
        select c.id as clip_id, part,
          case
            when public.tv_search_key(part) = qk then 1
            when public.tv_search_key(part) like '%' || qk || '%' then 0.8
            else extensions.similarity(public.tv_search_key(part), qk)
          end as score
        from public.workout_clips c
        cross join lateral unnest(public.tv_horse_names(c.horse_name)) as part
        where c.hidden = false and c.category = 'workouts' and c.source = 'losalamitos' and part <> ''
          and (
            public.tv_search_key(part) like '%' || qk || '%'
            or extensions.similarity(public.tv_search_key(part), qk) >= 0.4
          )
        union
        select c.id, part,
          case
            when public.tv_search_key(part) = qk then 1
            when public.tv_search_key(part) like '%' || qk || '%' then 0.8
            else extensions.similarity(public.tv_search_key(part), qk)
          end
        from public.workout_clips c
        join public.workout_clip_horses l on l.clip_id = c.id
        cross join lateral unnest(public.tv_horse_names(l.horse_name)) as part
        where c.hidden = false and c.category = 'workouts' and c.source = 'losalamitos' and part <> ''
          and (
            public.tv_search_key(part) like '%' || qk || '%'
            or extensions.similarity(public.tv_search_key(part), qk) >= 0.4
          )
      ) parts
      group by public.tv_search_key(part)
    ) s
  loop
    if exists (
      select 1 from jsonb_array_elements(horses) item
      where public.tv_search_key(item->>'name') = stubs->>'key'
    ) then
      select coalesce(jsonb_agg(
        case
          when public.tv_search_key(item->>'name') = stubs->>'key' then item || jsonb_build_object(
            'clipCount', greatest(coalesce((item->>'clipCount')::int, 0), (stubs->>'clips')::int),
            'score', greatest(coalesce((item->>'score')::numeric, 0), (stubs->>'score')::numeric)
          )
          else item
        end
        order by coalesce((item->>'score')::numeric, 0) desc, item->>'name'
      ), '[]'::jsonb)
      into horses
      from jsonb_array_elements(horses) item;
    else
      horses := horses || jsonb_build_array(jsonb_build_object(
        'id', 'clip:' || (stubs->>'key'),
        'name', stubs->>'name',
        'breed', 'Quarter Horse',
        'claimed', false,
        'clipCount', (stubs->>'clips')::int,
        'source', 'clip',
        'score', (stubs->>'score')::numeric
      ));
    end if;
  end loop;

  select coalesce(jsonb_agg(item order by (item->>'score')::numeric desc, item->>'name'), '[]'::jsonb)
    into horses
  from (
    select item from jsonb_array_elements(horses) item
    order by (item->>'score')::numeric desc, item->>'name'
    limit lim
  ) picked;

  select coalesce(jsonb_agg(to_jsonb(s) order by s."workDate" desc nulls last, s.title), '[]'::jsonb) into workouts
  from (
    select c.id::text as id, c.title, c.track, c.breed,
      c.work_date as "workDate", c.credit, c.source, c.category,
      public.tv_horse_names(c.horse_name) as "horseNames"
    from public.workout_clips c
    where c.hidden = false and c.category = 'workouts'
      and (
        public.tv_search_key(c.horse_name) like '%' || qk || '%'
        or public.tv_search_key(c.track) like '%' || qk || '%'
        or extensions.similarity(public.tv_search_key(c.horse_name), qk) >= 0.4
        or extensions.similarity(public.tv_search_key(c.track), qk) >= 0.4
        or exists (
          select 1 from public.workout_clip_horses l
          where l.clip_id = c.id
            and (
              public.tv_search_key(l.horse_name) like '%' || qk || '%'
              or extensions.similarity(public.tv_search_key(l.horse_name), qk) >= 0.4
            )
        )
      )
    order by c.work_date desc nulls last, c.title
    limit lim
  ) s;

  select coalesce(jsonb_agg(to_jsonb(s) order by s."workDate" desc nulls last, s.title), '[]'::jsonb) into replays
  from (
    select c.id::text as id, c.title, c.horse_name as "horseName", c.track, c.breed,
      c.work_date as "workDate", c.credit, c.source, c.category
    from public.workout_clips c
    where c.hidden = false and c.category = 'races'
      and (
        public.tv_search_key(c.horse_name) like '%' || qk || '%'
        or public.tv_search_key(c.track) like '%' || qk || '%'
        or public.tv_search_key(c.title) like '%' || qk || '%'
        or extensions.similarity(public.tv_search_key(c.title), qk) >= 0.4
        or extensions.similarity(public.tv_search_key(c.track), qk) >= 0.4
      )
    order by c.work_date desc nulls last, c.title
    limit lim
  ) s;

  select coalesce(jsonb_agg(to_jsonb(s) order by s."workDate" desc nulls last, s.title), '[]'::jsonb) into sales
  from (
    select c.id::text as id, c.title, c.horse_name as "horseName", c.track,
      c.work_date as "workDate", c.credit, c.source
    from public.workout_clips c
    where c.hidden = false and c.category = 'sales'
      and (
        public.tv_search_key(c.horse_name) like '%' || qk || '%'
        or public.tv_search_key(c.track) like '%' || qk || '%'
        or public.tv_search_key(c.title) like '%' || qk || '%'
        or extensions.similarity(public.tv_search_key(c.title), qk) >= 0.4
      )
    order by c.work_date desc nulls last, c.title
    limit lim
  ) s;

  select c.relname, a.attname into auction_table, auction_column
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
  where n.nspname = 'public' and c.relkind = 'r' and c.relname ~* 'auction'
    and a.attname in ('name', 'title', 'horse_name')
  order by case a.attname when 'name' then 0 when 'title' then 1 else 2 end
  limit 1;

  if auction_table is not null then
    begin
      execute format($sql$
        select coalesce(jsonb_agg(to_jsonb(s) order by s.score desc, s.name), '[]'::jsonb)
        from (
          select id::text as id, %1$I as name, 'auction' as source,
            case
              when public.tv_search_key(%1$I) = $1 then 1
              when public.tv_search_key(%1$I) like '%%' || $1 || '%%' then 0.8
              else extensions.similarity(public.tv_search_key(%1$I), $1)
            end as score
          from public.%2$I
          where public.tv_search_key(%1$I) like '%%' || $1 || '%%'
             or extensions.similarity(public.tv_search_key(%1$I), $1) >= 0.4
          limit $2
        ) s
      $sql$, auction_column, auction_table) into stubs using qk, lim;
      sales := sales || coalesce(stubs, '[]'::jsonb);
    exception
      when undefined_table or undefined_column then
        null;
    end;
  end if;

  return jsonb_build_object('horses', horses, 'workouts', workouts, 'replays', replays, 'sales', sales);
end;
$$;

create or replace function public.tv_search_suggest(p_limit int, p_recent text)
returns jsonb
language plpgsql
stable
set search_path = public, extensions
as $$
declare
  lim int := least(greatest(coalesce(p_limit, 8), 1), 25);
  trending jsonb := '[]'::jsonb;
  tracks jsonb := '[]'::jsonb;
  recent jsonb := '[]'::jsonb;
  stub_follows jsonb := '{}'::jsonb;
begin
  if to_regclass('public.workout_index_follows') is not null and to_regclass('public.workout_index_horses') is not null then
    begin
      execute $sql$
        select coalesce(jsonb_object_agg(public.tv_search_key(w.name), n), '{}'::jsonb)
        from (
          select w.name, count(*)::int as n
          from public.workout_index_follows f
          join public.workout_index_horses w on w.id = f.horse_id
          group by w.name
        ) s
      $sql$ into stub_follows;
    exception
      when undefined_table or undefined_column then
        stub_follows := '{}'::jsonb;
    end;
  end if;

  select coalesce(jsonb_agg(to_jsonb(s) order by s.score desc, s.name), '[]'::jsonb) into trending
  from (
    select name, breed, claimed, clips as "clipCount", follows as "followCount", clips + follows as score
    from (
      select name, 'Quarter Horse' as breed, claimed, clips,
        coalesce((stub_follows->>public.tv_search_key(name))::int, 0)
          + coalesce((
            select count(*)::int from public.racing_follows f
            join public.racing_horses rh on rh.id = f.horse_id
            where f.kind = 'horse' and public.tv_search_key(rh.name) = public.tv_search_key(g.name)
          ), 0) as follows
      from (
        select (array_agg(part order by length(part), part))[1] as name,
          bool_or(l.match_status = 'confirmed' or h.id is not null) as claimed,
          count(distinct l.clip_id)::int as clips
        from public.workout_clip_horses l
        join public.workout_clips c on c.id = l.clip_id
        left join public.owner_horses h on h.id = l.owner_horse_id
        cross join lateral unnest(public.tv_horse_names(l.horse_name)) as part
        where c.hidden = false
          and c.source = 'losalamitos'
          and part <> ''
          and coalesce(c.work_date, c.created_at::date) >= current_date - 30
        group by public.tv_search_key(part)
      ) g
    ) ranked
    order by clips + follows desc, name
    limit lim
  ) s;

  select coalesce(jsonb_agg(to_jsonb(s) order by s."clipCount" desc, s.track), '[]'::jsonb) into tracks
  from (
    select c.track, count(*)::int as "clipCount"
    from public.workout_clips c
    where c.hidden = false and btrim(c.track) <> ''
    group by c.track
    order by count(*) desc, c.track
    limit lim
  ) s;

  if btrim(coalesce(p_recent, '')) <> '' then
    select coalesce(jsonb_agg(to_jsonb(s) order by s.ord), '[]'::jsonb) into recent
    from (
      select distinct on (public.tv_search_key(part))
        btrim(part) as name,
        coalesce(h.breed, '') as breed,
        h.id is not null as claimed,
        (select count(*)::int from public.workout_clip_horses l where public.tv_search_key(l.horse_name) = public.tv_search_key(part)) as "clipCount",
        ord
      from unnest(string_to_array(left(p_recent, 500), ',')) with ordinality as listed(part, ord)
      left join public.owner_horses h on public.tv_search_key(h.name) = public.tv_search_key(btrim(part))
      where length(public.tv_search_key(part)) >= 2
        and (
          h.id is not null
          or exists (
            select 1 from public.workout_clip_horses l
            where public.tv_search_key(l.horse_name) = public.tv_search_key(btrim(part))
          )
        )
      order by public.tv_search_key(part), ord
    ) s;
  end if;

  return jsonb_build_object('trending', trending, 'tracks', tracks, 'recent', recent);
end;
$$;

revoke all on function public.tv_search_key(text) from public, anon, authenticated;
revoke all on function public.tv_horse_names(text) from public, anon, authenticated;
revoke all on function public.tv_search_catalog(text, int) from public, anon, authenticated;
revoke all on function public.tv_search_suggest(int, text) from public, anon, authenticated;
grant execute on function public.tv_search_key(text) to service_role;
grant execute on function public.tv_horse_names(text) to service_role;
grant execute on function public.tv_search_catalog(text, int) to service_role;
grant execute on function public.tv_search_suggest(int, text) to service_role;

notify pgrst, 'reload schema';
commit;
