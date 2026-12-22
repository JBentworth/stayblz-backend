-- Reverses 202612250007_nomination_publish_guard.sql.
-- Removes the publish guard and puts back the bulk verify and undo functions exactly as 202612230001 made them.
-- WARNING: that restores the old bulk verify, which publishes races and verifies deadlines without an official
-- source. Keep NOMINATIONS_BULK_VERIFY off while this is rolled back. Apply this file before rolling back the
-- application code: the Stage 1 API keeps working on these functions (only exact-batch undo, which calls
-- nomination_bulk_unverify(uuid, uuid, boolean), answers 503), while the previous API on the guarded database
-- fails. Then deploy the previous API and website if they must go back too. No rows are changed.
begin;

drop trigger if exists nomination_deadlines_publish_guard on public.nomination_deadlines;
drop trigger if exists nomination_races_publish_guard on public.nomination_races;
drop function if exists public.nomination_deadline_publish_guard();
drop function if exists public.nomination_race_publish_guard();
drop function if exists public.nomination_bulk_unverify(uuid, uuid, boolean);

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

revoke all on function public.nomination_bulk_verify(uuid, uuid[], boolean, boolean) from public, anon, authenticated;
revoke all on function public.nomination_bulk_unverify(uuid, uuid[], boolean, boolean) from public, anon, authenticated;
grant execute on function public.nomination_bulk_verify(uuid, uuid[], boolean, boolean) to service_role;
grant execute on function public.nomination_bulk_unverify(uuid, uuid[], boolean, boolean) to service_role;

notify pgrst, 'reload schema';
commit;
