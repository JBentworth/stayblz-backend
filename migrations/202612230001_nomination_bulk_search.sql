-- Bulk verify for nomination drafts, plus a state and track slug on each race for member search.
-- Apply after 202612210001_horse_dam_sire.sql. Additive. Not applied to production by this file.
begin;

-- Same names as stateCode() in src/lib/nominationEligibility.ts.
create or replace function public.nomination_state_code(raw text) returns text
language sql immutable as $$
  select case
    when raw is null or btrim(raw) = '' then null
    when upper(btrim(raw)) in (
      'AL','AK','AZ','AR','CA','CO','CT','DE','FL','GA','HI','ID','IL','IN','IA','KS','KY','LA','ME','MD',
      'MA','MI','MN','MS','MO','MT','NE','NV','NH','NJ','NM','NY','NC','ND','OH','OK','OR','PA','RI','SC',
      'SD','TN','TX','UT','VT','VA','WA','WV','WI','WY'
    ) then upper(btrim(raw))
    else case lower(regexp_replace(btrim(raw), '\s+', ' ', 'g'))
      when 'alabama' then 'AL' when 'alaska' then 'AK' when 'arizona' then 'AZ' when 'arkansas' then 'AR'
      when 'california' then 'CA' when 'colorado' then 'CO' when 'connecticut' then 'CT' when 'delaware' then 'DE'
      when 'florida' then 'FL' when 'georgia' then 'GA' when 'hawaii' then 'HI' when 'idaho' then 'ID'
      when 'illinois' then 'IL' when 'indiana' then 'IN' when 'iowa' then 'IA' when 'kansas' then 'KS'
      when 'kentucky' then 'KY' when 'louisiana' then 'LA' when 'maine' then 'ME' when 'maryland' then 'MD'
      when 'massachusetts' then 'MA' when 'michigan' then 'MI' when 'minnesota' then 'MN' when 'mississippi' then 'MS'
      when 'missouri' then 'MO' when 'montana' then 'MT' when 'nebraska' then 'NE' when 'nevada' then 'NV'
      when 'new hampshire' then 'NH' when 'new jersey' then 'NJ' when 'new mexico' then 'NM' when 'new york' then 'NY'
      when 'north carolina' then 'NC' when 'north dakota' then 'ND' when 'ohio' then 'OH' when 'oklahoma' then 'OK'
      when 'oregon' then 'OR' when 'pennsylvania' then 'PA' when 'rhode island' then 'RI' when 'south carolina' then 'SC'
      when 'south dakota' then 'SD' when 'tennessee' then 'TN' when 'texas' then 'TX' when 'utah' then 'UT'
      when 'vermont' then 'VT' when 'virginia' then 'VA' when 'washington' then 'WA' when 'west virginia' then 'WV'
      when 'wisconsin' then 'WI' when 'wyoming' then 'WY'
      else null
    end
  end;
$$;

create or replace function public.nomination_track_slug(p_name text, p_id uuid) returns text
language plpgsql stable as $$
declare
  base text;
  candidate text;
  n int := 2;
begin
  base := left(trim(both '-' from regexp_replace(lower(coalesce(p_name, '')), '[^a-z0-9]+', '-', 'g')), 48);
  if base is null or base = '' then base := 'track'; end if;
  candidate := base;
  while exists (select 1 from public.nomination_tracks where slug = candidate and id is distinct from p_id) loop
    candidate := base || '-' || n;
    n := n + 1;
    if n > 500 then candidate := base || '-' || substr(p_id::text, 1, 8); exit; end if;
  end loop;
  return candidate;
end $$;

alter table public.nomination_tracks
  add column if not exists slug text;

do $$
declare r record;
begin
  for r in select id, name from public.nomination_tracks where slug is null or btrim(slug) = '' order by created_at, id loop
    update public.nomination_tracks set slug = public.nomination_track_slug(r.name, r.id) where id = r.id;
  end loop;
end $$;

alter table public.nomination_tracks
  alter column slug set not null;
create unique index if not exists nomination_tracks_slug_idx on public.nomination_tracks (slug);

create or replace function public.nomination_track_slug_fill() returns trigger
language plpgsql as $$
begin
  if tg_op = 'INSERT' or new.slug is null or btrim(new.slug) = '' then
    new.slug := public.nomination_track_slug(new.name, new.id);
  end if;
  return new;
end $$;

drop trigger if exists nomination_tracks_slug_fill on public.nomination_tracks;
create trigger nomination_tracks_slug_fill
  before insert or update of name, slug on public.nomination_tracks
  for each row execute function public.nomination_track_slug_fill();

alter table public.nomination_races
  add column if not exists state text check (state is null or state ~ '^[A-Z]{2}$'),
  add column if not exists verified_at timestamptz;

alter table public.nomination_deadlines
  add column if not exists verified_at timestamptz;

create or replace function public.nomination_race_state_fill() returns trigger
language plpgsql as $$
declare code text;
begin
  if tg_op = 'UPDATE' and new.track_id is distinct from old.track_id then
    select public.nomination_state_code(state) into code from public.nomination_tracks where id = new.track_id;
    if code is not null then new.state := code; end if;
    return new;
  end if;
  if new.state is null and new.track_id is not null then
    select public.nomination_state_code(state) into code from public.nomination_tracks where id = new.track_id;
    if code is not null then new.state := code; end if;
  end if;
  return new;
end $$;

drop trigger if exists nomination_races_state_fill on public.nomination_races;
create trigger nomination_races_state_fill
  before insert or update of track_id, state on public.nomination_races
  for each row execute function public.nomination_race_state_fill();

update public.nomination_races r
set state = public.nomination_state_code(t.state)
from public.nomination_tracks t
where r.track_id = t.id
  and r.state is null
  and public.nomination_state_code(t.state) is not null;

create index if not exists nomination_races_state_idx on public.nomination_races (state) where state is not null;
create index if not exists nomination_races_track_status_idx on public.nomination_races (track_id, status);
create index if not exists nomination_deadlines_due_idx
  on public.nomination_deadlines (race_id, due_on)
  where verification = 'verified' and status = 'published';

create table if not exists public.nomination_verify_batches (
  id uuid primary key default gen_random_uuid(),
  created_by uuid references public.accounts(id) on delete set null,
  scope text not null check (scope in ('all_drafts', 'races')),
  race_ids uuid[] not null default '{}',
  created_at timestamptz not null default now(),
  undone_at timestamptz,
  undone_by uuid references public.accounts(id) on delete set null
);
create index if not exists nomination_verify_batches_open_idx
  on public.nomination_verify_batches (scope, created_at desc)
  where undone_at is null;

create table if not exists public.nomination_verify_batch_rows (
  batch_id uuid not null references public.nomination_verify_batches(id) on delete cascade,
  entity text not null check (entity in ('race', 'deadline', 'document')),
  entity_id uuid not null,
  before jsonb not null,
  primary key (batch_id, entity, entity_id)
);

alter table public.nomination_verify_batches enable row level security;
alter table public.nomination_verify_batch_rows enable row level security;
revoke all on public.nomination_verify_batches from public, anon, authenticated;
revoke all on public.nomination_verify_batch_rows from public, anon, authenticated;
grant select, insert, update, delete on public.nomination_verify_batches to service_role;
grant select, insert, update, delete on public.nomination_verify_batch_rows to service_role;

create or replace function public.nomination_race_http(p_race uuid) returns boolean
language sql stable as $$
  select exists (
    select 1 from public.nomination_races r
    where r.id = p_race and (
      r.form_url ilike 'http://%' or r.official_page_url ilike 'http://%' or r.source_url ilike 'http://%'
      or r.eligibility_note ilike '%http://%' or r.source_label ilike '%http://%'
    )
  ) or exists (
    select 1 from public.nomination_deadlines d
    where d.race_id = p_race and (
      d.form_url ilike 'http://%' or d.source_url ilike 'http://%' or d.how_to_pay_source_url ilike 'http://%'
      or d.how_to_pay ilike '%http://%' or d.due_note ilike '%http://%' or d.label ilike '%http://%'
    )
  ) or exists (
    select 1 from public.nomination_documents doc
    where doc.race_id = p_race and doc.source_url ilike 'http://%'
  ) or exists (
    select 1 from public.nomination_deadline_sources s
    join public.nomination_deadlines d on d.id = s.deadline_id
    where d.race_id = p_race and s.source_url ilike 'http://%'
  );
$$;

create or replace function public.nomination_bulk_verify(
  p_admin uuid,
  p_race_ids uuid[],
  p_all boolean,
  p_dry boolean
) returns jsonb
language plpgsql as $$
declare
  r public.nomination_races%rowtype;
  d public.nomination_deadlines%rowtype;
  doc public.nomination_documents%rowtype;
  reasons text[];
  skipped jsonb := '[]'::jsonb;
  plan jsonb := '[]'::jsonb;
  v_races int := 0;
  v_deadlines int := 0;
  v_docs int := 0;
  v_done_races int := 0;
  v_done_deadlines int := 0;
  v_done_docs int := 0;
  v_batch uuid;
  v_today date := (now() at time zone 'America/Denver')::date;
  v_scope text := case when p_all then 'all_drafts' else 'races' end;
  v_ids uuid[];
  item jsonb;
begin
  if p_all is not true and (p_race_ids is null or cardinality(p_race_ids) = 0) then
    raise exception 'invalid_scope';
  end if;
  select coalesce(array_agg(id order by id), '{}') into v_ids from unnest(coalesce(p_race_ids, '{}')) as id;

  for r in
    select * from public.nomination_races
    where (p_all and status = 'draft') or (p_all is not true and id = any(v_ids))
    order by name
  loop
    reasons := array[]::text[];
    if r.year is null then reasons := array_append(reasons, 'no year'); end if;
    if public.nomination_race_http(r.id) then reasons := array_append(reasons, 'http:// link'); end if;
    if not exists (
      select 1 from public.nomination_documents pdf
      where pdf.race_id = r.id and pdf.content_type = 'application/pdf'
    ) then reasons := array_append(reasons, 'missing PDF'); end if;
    if not exists (
      select 1 from public.nomination_deadlines dated
      where dated.race_id = r.id and dated.due_on is not null
        and dated.status in ('draft', 'published') and dated.verification <> 'disputed'
    ) then reasons := array_append(reasons, 'no deadline date'); end if;

    if cardinality(reasons) > 0 then
      skipped := skipped || jsonb_build_array(jsonb_build_object(
        'kind', 'race', 'id', r.id, 'raceId', r.id, 'name', r.name, 'reasons', to_jsonb(reasons)
      ));
      continue;
    end if;

    if r.status = 'draft' then
      v_races := v_races + 1;
      plan := plan || jsonb_build_array(jsonb_build_object(
        'entity', 'race', 'id', r.id,
        'before', jsonb_build_object(
          'status', r.status, 'verified_by', r.verified_by, 'verified_at', r.verified_at, 'last_verified_on', r.last_verified_on
        )
      ));
    else
      v_done_races := v_done_races + 1;
    end if;

    for d in
      select * from public.nomination_deadlines
      where race_id = r.id and due_on is not null and status = 'draft' and verification = 'unverified'
    loop
      v_deadlines := v_deadlines + 1;
      plan := plan || jsonb_build_array(jsonb_build_object(
        'entity', 'deadline', 'id', d.id,
        'before', jsonb_build_object(
          'status', d.status, 'verification', d.verification, 'verified_by', d.verified_by,
          'verified_at', d.verified_at, 'last_verified_on', d.last_verified_on
        )
      ));
    end loop;

    for d in
      select * from public.nomination_deadlines
      where race_id = r.id and due_on is not null and verification = 'verified'
    loop
      v_done_deadlines := v_done_deadlines + 1;
    end loop;

    for d in
      select * from public.nomination_deadlines
      where race_id = r.id and due_on is null and status = 'draft' and verification = 'unverified'
    loop
      skipped := skipped || jsonb_build_array(jsonb_build_object(
        'kind', 'deadline', 'id', d.id, 'raceId', r.id, 'name', coalesce(nullif(d.label, ''), r.name),
        'reasons', jsonb_build_array('no deadline date')
      ));
    end loop;

    for doc in
      select * from public.nomination_documents
      where race_id = r.id and content_type = 'application/pdf' and verified_at is null
    loop
      v_docs := v_docs + 1;
      plan := plan || jsonb_build_array(jsonb_build_object(
        'entity', 'document', 'id', doc.id,
        'before', jsonb_build_object('verified_by', doc.verified_by, 'verified_at', doc.verified_at)
      ));
    end loop;

    for doc in
      select * from public.nomination_documents
      where race_id = r.id and content_type = 'application/pdf' and verified_at is not null
    loop
      v_done_docs := v_done_docs + 1;
    end loop;
  end loop;

  if p_dry is not true and jsonb_array_length(plan) > 0 then
    insert into public.nomination_verify_batches (created_by, scope, race_ids)
    values (p_admin, v_scope, case when p_all then '{}' else v_ids end)
    returning id into v_batch;

    for item in select value from jsonb_array_elements(plan) as t(value) loop
      insert into public.nomination_verify_batch_rows (batch_id, entity, entity_id, before)
      values (v_batch, item->>'entity', (item->>'id')::uuid, item->'before');
      if item->>'entity' = 'race' then
        update public.nomination_races
        set status = 'published', verified_by = p_admin, verified_at = now(), last_verified_on = v_today, updated_at = now()
        where id = (item->>'id')::uuid and status = 'draft';
      elsif item->>'entity' = 'deadline' then
        update public.nomination_deadlines
        set verification = 'verified', status = 'published', verified_by = p_admin, verified_at = now(),
            last_verified_on = v_today, updated_at = now()
        where id = (item->>'id')::uuid and status = 'draft' and verification = 'unverified' and due_on is not null;
      elsif item->>'entity' = 'document' then
        update public.nomination_documents
        set verified_by = p_admin, verified_at = now()
        where id = (item->>'id')::uuid and verified_at is null and content_type = 'application/pdf';
      end if;
    end loop;
  end if;

  return jsonb_build_object(
    'dryRun', p_dry is true,
    'batchId', v_batch,
    'counts', jsonb_build_object('races', v_races, 'deadlines', v_deadlines, 'documents', v_docs),
    'alreadyVerified', jsonb_build_object('races', v_done_races, 'deadlines', v_done_deadlines, 'documents', v_done_docs),
    'ineligible', skipped
  );
end $$;

create or replace function public.nomination_bulk_unverify(
  p_admin uuid,
  p_race_ids uuid[],
  p_all boolean,
  p_dry boolean
) returns jsonb
language plpgsql as $$
declare
  v_batch uuid;
  v_undone timestamptz;
  v_scope text := case when p_all then 'all_drafts' else 'races' end;
  v_ids uuid[];
  v_races int := 0;
  v_deadlines int := 0;
  v_docs int := 0;
  row public.nomination_verify_batch_rows%rowtype;
begin
  if p_all is not true and (p_race_ids is null or cardinality(p_race_ids) = 0) then
    raise exception 'invalid_scope';
  end if;
  select coalesce(array_agg(id order by id), '{}') into v_ids from unnest(coalesce(p_race_ids, '{}')) as id;

  select id, undone_at into v_batch, v_undone
  from public.nomination_verify_batches
  where scope = v_scope
    and (v_scope = 'all_drafts' or race_ids = v_ids)
  order by created_at desc
  limit 1;

  if v_batch is null or v_undone is not null then
    return jsonb_build_object(
      'dryRun', p_dry is true,
      'batchId', case when v_undone is null then null else v_batch end,
      'alreadyUndone', v_undone is not null,
      'counts', jsonb_build_object('races', 0, 'deadlines', 0, 'documents', 0)
    );
  end if;

  select
    count(*) filter (where entity = 'race'),
    count(*) filter (where entity = 'deadline'),
    count(*) filter (where entity = 'document')
  into v_races, v_deadlines, v_docs
  from public.nomination_verify_batch_rows
  where batch_id = v_batch;

  if p_dry is not true then
    for row in select * from public.nomination_verify_batch_rows where batch_id = v_batch loop
      if row.entity = 'race' then
        update public.nomination_races set
          status = row.before->>'status',
          verified_by = (row.before->>'verified_by')::uuid,
          verified_at = (row.before->>'verified_at')::timestamptz,
          last_verified_on = (row.before->>'last_verified_on')::date,
          updated_at = now()
        where id = row.entity_id;
      elsif row.entity = 'deadline' then
        update public.nomination_deadlines set
          status = row.before->>'status',
          verification = row.before->>'verification',
          verified_by = (row.before->>'verified_by')::uuid,
          verified_at = (row.before->>'verified_at')::timestamptz,
          last_verified_on = (row.before->>'last_verified_on')::date,
          updated_at = now()
        where id = row.entity_id;
      elsif row.entity = 'document' then
        update public.nomination_documents set
          verified_by = (row.before->>'verified_by')::uuid,
          verified_at = (row.before->>'verified_at')::timestamptz
        where id = row.entity_id;
      end if;
    end loop;
    update public.nomination_verify_batches
    set undone_at = now(), undone_by = p_admin
    where id = v_batch and undone_at is null;
  end if;

  return jsonb_build_object(
    'dryRun', p_dry is true,
    'batchId', v_batch,
    'alreadyUndone', false,
    'counts', jsonb_build_object('races', v_races, 'deadlines', v_deadlines, 'documents', v_docs)
  );
end $$;

revoke all on function public.nomination_state_code(text) from public, anon, authenticated;
revoke all on function public.nomination_track_slug(text, uuid) from public, anon, authenticated;
revoke all on function public.nomination_track_slug_fill() from public, anon, authenticated;
revoke all on function public.nomination_race_state_fill() from public, anon, authenticated;
revoke all on function public.nomination_race_http(uuid) from public, anon, authenticated;
revoke all on function public.nomination_bulk_verify(uuid, uuid[], boolean, boolean) from public, anon, authenticated;
revoke all on function public.nomination_bulk_unverify(uuid, uuid[], boolean, boolean) from public, anon, authenticated;
grant execute on function public.nomination_state_code(text) to service_role;
grant execute on function public.nomination_track_slug(text, uuid) to service_role;
grant execute on function public.nomination_track_slug_fill() to service_role;
grant execute on function public.nomination_race_state_fill() to service_role;
grant execute on function public.nomination_race_http(uuid) to service_role;
grant execute on function public.nomination_bulk_verify(uuid, uuid[], boolean, boolean) to service_role;
grant execute on function public.nomination_bulk_unverify(uuid, uuid[], boolean, boolean) to service_role;

notify pgrst, 'reload schema';
commit;
