-- Stage 1 safety fix for the nominations calendar (task #28).
-- Apply after 202612240001_nomination_reminder_days.sql. Additive: no table, column, or row is changed or removed.
-- Not applied to production by this file. Reverse with 202612250007_nomination_publish_guard.down.sql.
--
-- 1. A publish guard on races and deadlines. A row can only be saved as published with an official source:
--    - deadline: verified, source official or association_email, an https source link, and a last-verified day;
--    - race: source official or association_email, an https source link, and a last-verified day.
--    The guard is a trigger, not a CHECK, so rows published before this file stay as they are (members still see
--    them) and unrelated updates to them, such as an account being deleted and verified_by becoming null, still
--    work. It fires on every insert, and on updates that set status, verification, source_kind, source_url, or
--    last_verified_on. Run the read-only preflight queries in docs/nominations-api.md before applying.
-- 2. nomination_bulk_verify is review only: a real run (p_dry false) raises bulk_verify_disabled.
-- 3. nomination_bulk_unverify takes one exact batch id. It reverts only rows nobody has changed since that batch,
--    lists the others as skipped, and writes a change-log row for each race and deadline it reverts.
begin;

create or replace function public.nomination_deadline_publish_guard() returns trigger
language plpgsql as $$
begin
  if new.status = 'published' and not (
    new.verification = 'verified'
    and new.source_kind in ('official', 'association_email')
    and coalesce(new.source_url, '') ~ '^https://'
    and new.last_verified_on is not null
  ) then
    raise exception 'nomination_publish_guard: a published deadline needs verification, an official https source, and a last-verified date'
      using errcode = '23514';
  end if;
  return new;
end $$;

drop trigger if exists nomination_deadlines_publish_guard on public.nomination_deadlines;
create trigger nomination_deadlines_publish_guard
  before insert or update of status, verification, source_kind, source_url, last_verified_on
  on public.nomination_deadlines
  for each row execute function public.nomination_deadline_publish_guard();

create or replace function public.nomination_race_publish_guard() returns trigger
language plpgsql as $$
begin
  if new.status = 'published' and not (
    new.source_kind in ('official', 'association_email')
    and coalesce(new.source_url, '') ~ '^https://'
    and new.last_verified_on is not null
  ) then
    raise exception 'nomination_publish_guard: a published race needs an official https source and a last-verified date'
      using errcode = '23514';
  end if;
  return new;
end $$;

drop trigger if exists nomination_races_publish_guard on public.nomination_races;
create trigger nomination_races_publish_guard
  before insert or update of status, source_kind, source_url, last_verified_on
  on public.nomination_races
  for each row execute function public.nomination_race_publish_guard();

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
  v_ids uuid[];
begin
  -- Stage 1: review only. A real run is refused; verify each deadline against its official source instead.
  if p_dry is not true then
    raise exception 'bulk_verify_disabled';
  end if;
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

  return jsonb_build_object(
    'dryRun', p_dry is true,
    'batchId', null,
    'counts', jsonb_build_object('races', v_races, 'deadlines', v_deadlines, 'documents', v_docs),
    'alreadyVerified', jsonb_build_object('races', v_done_races, 'deadlines', v_done_deadlines, 'documents', v_done_docs),
    'ineligible', skipped
  );
end $$;

drop function if exists public.nomination_bulk_unverify(uuid, uuid[], boolean, boolean);

create or replace function public.nomination_bulk_unverify(
  p_admin uuid,
  p_batch uuid,
  p_dry boolean
) returns jsonb
language plpgsql as $$
declare
  b public.nomination_verify_batches%rowtype;
  item public.nomination_verify_batch_rows%rowtype;
  r public.nomination_races%rowtype;
  d public.nomination_deadlines%rowtype;
  doc public.nomination_documents%rowtype;
  v_found boolean;
  v_ok boolean;
  v_after jsonb;
  v_races int := 0;
  v_deadlines int := 0;
  v_docs int := 0;
  skipped jsonb := '[]'::jsonb;
begin
  if p_batch is null then
    raise exception 'invalid_batch';
  end if;

  select * into b from public.nomination_verify_batches where id = p_batch for update;
  if not found then
    return jsonb_build_object('found', false, 'dryRun', p_dry is true, 'batchId', p_batch);
  end if;
  if b.undone_at is not null then
    return jsonb_build_object(
      'found', true,
      'dryRun', p_dry is true,
      'batchId', b.id,
      'alreadyUndone', true,
      'undoneAt', b.undone_at,
      'counts', jsonb_build_object('races', 0, 'deadlines', 0, 'documents', 0),
      'skipped', '[]'::jsonb
    );
  end if;

  -- The batch set verified_at and updated_at to its own transaction time, which is also b.created_at.
  -- A row still carrying that time is untouched since the batch. Anything else is left alone.
  for item in
    select * from public.nomination_verify_batch_rows where batch_id = b.id order by entity, entity_id
  loop
    v_ok := false;
    v_found := false;
    if item.entity = 'race' then
      select * into r from public.nomination_races where id = item.entity_id for update;
      v_found := found;
      v_ok := coalesce(v_found and r.status = 'published' and r.verified_at = b.created_at and r.updated_at = b.created_at, false);
      if v_ok then
        v_races := v_races + 1;
        if p_dry is not true then
          update public.nomination_races as t set
            status = item.before->>'status',
            verified_by = (item.before->>'verified_by')::uuid,
            verified_at = (item.before->>'verified_at')::timestamptz,
            last_verified_on = (item.before->>'last_verified_on')::date,
            updated_at = now()
          where t.id = item.entity_id
          returning to_jsonb(t) into v_after;
          insert into public.nomination_change_log (entity, entity_id, changed_by, before, after, reason)
          values ('race', item.entity_id, p_admin, to_jsonb(r), v_after, left('bulk undo of batch ' || b.id::text, 300));
        end if;
      end if;
    elsif item.entity = 'deadline' then
      select * into d from public.nomination_deadlines where id = item.entity_id for update;
      v_found := found;
      v_ok := coalesce(v_found and d.status = 'published' and d.verification = 'verified'
        and d.verified_at = b.created_at and d.updated_at = b.created_at, false);
      if v_ok then
        v_deadlines := v_deadlines + 1;
        if p_dry is not true then
          update public.nomination_deadlines as t set
            status = item.before->>'status',
            verification = item.before->>'verification',
            verified_by = (item.before->>'verified_by')::uuid,
            verified_at = (item.before->>'verified_at')::timestamptz,
            last_verified_on = (item.before->>'last_verified_on')::date,
            updated_at = now()
          where t.id = item.entity_id
          returning to_jsonb(t) into v_after;
          insert into public.nomination_change_log (entity, entity_id, changed_by, before, after, reason)
          values ('deadline', item.entity_id, p_admin, to_jsonb(d), v_after, left('bulk undo of batch ' || b.id::text, 300));
        end if;
      end if;
    elsif item.entity = 'document' then
      select * into doc from public.nomination_documents where id = item.entity_id for update;
      v_found := found;
      v_ok := coalesce(v_found and doc.verified_at = b.created_at and doc.verified_by is not distinct from b.created_by, false);
      if v_ok then
        v_docs := v_docs + 1;
        if p_dry is not true then
          update public.nomination_documents set
            verified_by = (item.before->>'verified_by')::uuid,
            verified_at = (item.before->>'verified_at')::timestamptz
          where id = item.entity_id;
        end if;
      end if;
    end if;
    if not v_ok then
      skipped := skipped || jsonb_build_array(jsonb_build_object(
        'entity', item.entity,
        'id', item.entity_id,
        'reason', case when v_found then 'changed since the batch' else 'no longer exists' end
      ));
    end if;
  end loop;

  if p_dry is not true then
    update public.nomination_verify_batches
    set undone_at = now(), undone_by = p_admin
    where id = b.id and undone_at is null;
  end if;

  return jsonb_build_object(
    'found', true,
    'dryRun', p_dry is true,
    'batchId', b.id,
    'alreadyUndone', false,
    'counts', jsonb_build_object('races', v_races, 'deadlines', v_deadlines, 'documents', v_docs),
    'skipped', skipped
  );
end $$;

revoke all on function public.nomination_deadline_publish_guard() from public, anon, authenticated;
revoke all on function public.nomination_race_publish_guard() from public, anon, authenticated;
revoke all on function public.nomination_bulk_verify(uuid, uuid[], boolean, boolean) from public, anon, authenticated;
revoke all on function public.nomination_bulk_unverify(uuid, uuid, boolean) from public, anon, authenticated;
grant execute on function public.nomination_deadline_publish_guard() to service_role;
grant execute on function public.nomination_race_publish_guard() to service_role;
grant execute on function public.nomination_bulk_verify(uuid, uuid[], boolean, boolean) to service_role;
grant execute on function public.nomination_bulk_unverify(uuid, uuid, boolean) to service_role;

notify pgrst, 'reload schema';
commit;
