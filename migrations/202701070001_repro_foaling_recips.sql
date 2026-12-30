-- Recipient mares on foaling board, with the genetic cross they carry.
-- Apply after 202612310001, 202612310006, and 202701010002.
-- Additive. Deploy does not apply this file. Safe to re-run. Removes no data.
-- Until this file is applied, existing foaling-billing, pregnancy, and foaling
-- routes keep working. New recip check-in routes answer 503 schema_pending.
begin;

alter table public.repro_pregnancies
  add column if not exists donor_mare_name text not null default '';
alter table public.repro_pregnancies
  drop constraint if exists repro_pregnancies_donor_mare_name_check;
alter table public.repro_pregnancies
  add constraint repro_pregnancies_donor_mare_name_check
  check (char_length(donor_mare_name) <= 120);

alter table public.repro_pregnancies
  add column if not exists transfer_date date;

alter table public.repro_boarding_stays
  add column if not exists recip_idempotency_key text;
alter table public.repro_boarding_stays
  drop constraint if exists repro_boarding_stays_recip_idempotency_key_check;
alter table public.repro_boarding_stays
  add constraint repro_boarding_stays_recip_idempotency_key_check
  check (recip_idempotency_key is null or char_length(recip_idempotency_key) between 1 and 80);
create unique index if not exists repro_boarding_stays_recip_idempotency
  on public.repro_boarding_stays (stable_id, recip_idempotency_key)
  where recip_idempotency_key is not null;

-- Board charges keep the existing description, and add the cross when this
-- stay's mare is carrying a donor embryo.
create or replace function public.repro_bill_boarding_stay(
  p_stay_id uuid,
  p_stable_id uuid,
  p_through date,
  p_created_by uuid
) returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  stay public.repro_boarding_stays%rowtype;
  start_on date;
  end_on date;
  days integer;
  horse_label text;
  charge_id uuid;
  description text;
  cross_label text;
  sire_label text;
  donor_label text;
  months text[] := array['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
begin
  if p_stay_id is null or p_stable_id is null then
    raise exception 'stay_not_found';
  end if;

  select * into stay
  from public.repro_boarding_stays
  where id = p_stay_id and stable_id = p_stable_id
  for update;
  if not found then
    raise exception 'stay_not_found';
  end if;

  end_on := coalesce(p_through, current_date);
  if stay.departed_on is not null and end_on > stay.departed_on then
    end_on := stay.departed_on;
  end if;
  start_on := coalesce(stay.billed_through + 1, stay.arrived_on);

  if end_on < start_on then
    return jsonb_build_object(
      'billed', false,
      'days', 0,
      'stay_id', stay.id,
      'billed_through', stay.billed_through,
      'charge', null
    );
  end if;

  days := (end_on - start_on) + 1;

  select left(coalesce(nullif(btrim(h.inventory->>'horseName'), ''), 'Horse'), 120)
    into horse_label
  from public.member_horses h
  where h.id = stay.member_horse_id and h.stable_id = stay.stable_id;
  horse_label := coalesce(horse_label, 'Horse');

  -- Keep the generated-charge markers intact: prefix "Foaling board — " and
  -- the day-count "N days)". PR #504 recognizes board charges by stay link,
  -- category board, that prefix, and that marker. Later text may follow.
  description := left(
    'Foaling board — ' || stay.location_name || ' (' ||
    months[extract(month from start_on)::int] || ' ' || extract(day from start_on)::int || '–' ||
    months[extract(month from end_on)::int] || ' ' || extract(day from end_on)::int || ', ' ||
    days::text || case when days = 1 then ' day)' else ' days)' end,
    200
  );

  select
    nullif(btrim(p.stallion_name), ''),
    coalesce(
      nullif(btrim(p.donor_mare_name), ''),
      nullif(btrim(d.inventory->>'horseName'), '')
    )
    into sire_label, donor_label
  from public.repro_pregnancies p
  left join public.member_horses d
    on d.id = p.donor_horse_id and d.stable_id = p.stable_id
  where p.stable_id = stay.stable_id
    and p.carrying_horse_id = stay.member_horse_id
    and p.status in ('in_foal', 'foal_watch')
  order by p.updated_at desc
  limit 1;

  if sire_label is not null and donor_label is not null then
    cross_label := ' · ' || sire_label || ' x ' || donor_label;
    -- Append the cross only after the day-count marker, and trim the cross
    -- rather than the prefix or "N days)" if the line would pass 200 characters.
    if char_length(description) < 200 then
      description := description || left(cross_label, 200 - char_length(description));
    end if;
  end if;

  insert into public.billing_charges (
    stable_id, horse_id, horse_name, client_id, category, description,
    quantity, unit_cents, amount_cents, service_on, status, created_by, boarding_stay_id
  ) values (
    stay.stable_id,
    stay.member_horse_id,
    horse_label,
    stay.billing_client_id,
    'board',
    description,
    days,
    stay.day_rate_cents,
    days::bigint * stay.day_rate_cents,
    end_on,
    'unbilled',
    p_created_by,
    stay.id
  )
  returning id into charge_id;

  update public.repro_boarding_stays
  set billed_through = end_on, updated_at = now()
  where id = stay.id;

  return jsonb_build_object(
    'billed', true,
    'days', days,
    'stay_id', stay.id,
    'billed_through', end_on,
    'charge', (
      select jsonb_build_object(
        'id', c.id,
        'horse_id', c.horse_id,
        'horse_name', c.horse_name,
        'client_id', c.client_id,
        'category', c.category,
        'description', c.description,
        'quantity', c.quantity,
        'unit_cents', c.unit_cents,
        'amount_cents', c.amount_cents,
        'service_on', c.service_on,
        'status', c.status,
        'boarding_stay_id', c.boarding_stay_id
      )
      from public.billing_charges c
      where c.id = charge_id
    )
  );
end;
$$;

revoke all on function public.repro_bill_boarding_stay(uuid, uuid, date, uuid) from public, anon, authenticated, service_role;
grant execute on function public.repro_bill_boarding_stay(uuid, uuid, date, uuid) to service_role;

-- One transaction: horse (when new), recip mare, pregnancy, optional ET, and stay.
drop function if exists public.repro_check_in_foaling_recip(uuid, uuid, uuid, uuid, text, text, uuid, integer, date, text, text, text, text, uuid, uuid, date, date, text);
create or replace function public.repro_check_in_foaling_recip(
  p_stable_id uuid,
  p_created_by uuid,
  p_member_horse_id uuid,
  p_stay_id uuid,
  p_horse_name text,
  p_tag_number text,
  p_billing_client_id uuid,
  p_day_rate_cents integer,
  p_arrived_on date,
  p_location_name text,
  p_notes text,
  p_sire_name text,
  p_donor_mare_name text,
  p_donor_horse_id uuid,
  p_stallion_id uuid,
  p_conception_date date,
  p_transfer_date date,
  p_expected_foaling_date date,
  p_provider_name text,
  p_settled_through date,
  p_idempotency_key text,
  p_reuse_horse boolean,
  p_donor_horse_sent boolean,
  p_stallion_id_sent boolean
) returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  horse public.member_horses%rowtype;
  stay public.repro_boarding_stays%rowtype;
  mare public.repro_mares%rowtype;
  pregnancy public.repro_pregnancies%rowtype;
  transfer_id uuid;
  horse_id uuid;
  stay_id uuid;
  mare_id uuid;
  pregnancy_id uuid;
  created_horse boolean := false;
  created_stay boolean := false;
  horse_name text;
  tag_number text;
  donor_name text;
  sire_name text;
  stay_location text;
  idem_key text;
  conception date;
  expected date;
  watch date;
  saddle integer;
  inventory jsonb;
  has_provider boolean;
  dates_sent boolean;
  existing_client uuid;
  existing_sire text;
  existing_donor text;
begin
  if p_stable_id is null or p_created_by is null then
    raise exception 'recip_invalid';
  end if;
  if not exists (select 1 from public.member_stables s where s.id = p_stable_id) then
    raise exception 'recip_invalid';
  end if;

  sire_name := left(btrim(coalesce(p_sire_name, '')), 120);
  donor_name := left(btrim(coalesce(p_donor_mare_name, '')), 120);
  horse_name := left(btrim(coalesce(p_horse_name, '')), 120);
  tag_number := left(btrim(coalesce(p_tag_number, '')), 40);
  stay_location := left(btrim(coalesce(nullif(p_location_name, ''), 'Wyoming Ranch')), 120);
  idem_key := nullif(left(btrim(coalesce(p_idempotency_key, '')), 80), '');
  dates_sent := p_conception_date is not null or p_transfer_date is not null or p_expected_foaling_date is not null;
  if sire_name = '' or donor_name = '' then
    raise exception 'recip_cross_required';
  end if;

  perform pg_advisory_xact_lock(hashtext(p_stable_id::text || ':' || lower(horse_name) || ':' || tag_number || ':' || coalesce(idem_key, '')));

  if p_billing_client_id is not null then
    if not exists (
      select 1 from public.billing_clients c
      where c.id = p_billing_client_id and c.stable_id = p_stable_id and c.archived = false
    ) then
      raise exception 'recip_client_invalid';
    end if;
  end if;

  if p_donor_horse_id is not null then
    if not exists (
      select 1 from public.member_horses h
      where h.id = p_donor_horse_id and h.stable_id = p_stable_id
    ) then
      raise exception 'recip_donor_invalid';
    end if;
  end if;

  if p_stallion_id is not null then
    if not exists (select 1 from public.stallions s where s.id = p_stallion_id) then
      raise exception 'recip_sire_invalid';
    end if;
  end if;

  if idem_key is not null then
    select * into stay
    from public.repro_boarding_stays
    where stable_id = p_stable_id and recip_idempotency_key = idem_key
    for update;
    if found then
      if stay.departed_on is not null then
        raise exception 'recip_idempotency_closed';
      end if;
      horse_id := stay.member_horse_id;
      stay_id := stay.id;
    end if;
  end if;

  if stay_id is null and p_stay_id is not null then
    select * into stay
    from public.repro_boarding_stays
    where id = p_stay_id and stable_id = p_stable_id
    for update;
    if not found then
      raise exception 'stay_not_found';
    end if;
    if stay.departed_on is not null then
      raise exception 'recip_stay_closed';
    end if;
    horse_id := stay.member_horse_id;
    stay_id := stay.id;
  elsif stay_id is null and p_member_horse_id is not null then
    horse_id := p_member_horse_id;
  end if;

  if horse_id is not null then
    select * into horse
    from public.member_horses
    where id = horse_id and stable_id = p_stable_id
    for update;
    if not found then
      raise exception 'recip_horse_invalid';
    end if;
  else
    if horse_name = '' then
      raise exception 'recip_horse_required';
    end if;
    select h.* into horse
    from public.member_horses h
    where h.stable_id = p_stable_id
      and coalesce(h.inventory->>'foalingRecip', '') = 'true'
      and lower(btrim(coalesce(h.inventory->>'horseName', ''))) = lower(horse_name)
      and (
        tag_number = ''
        or coalesce(h.inventory->>'collarNumber', '') = tag_number
      )
    order by h.created_at
    limit 1
    for update;
    if found then
      horse_id := horse.id;
      select * into stay
      from public.repro_boarding_stays
      where stable_id = p_stable_id
        and member_horse_id = horse_id
        and departed_on is null
      for update;
      if found then
        stay_id := stay.id;
        existing_client := stay.billing_client_id;
        select p.stallion_name, coalesce(nullif(btrim(p.donor_mare_name), ''), '')
          into existing_sire, existing_donor
        from public.repro_pregnancies p
        where p.stable_id = p_stable_id
          and p.carrying_horse_id = horse_id
          and p.status in ('in_foal', 'foal_watch')
        order by p.updated_at desc
        limit 1;
        if existing_client is distinct from p_billing_client_id
          or lower(btrim(coalesce(existing_sire, ''))) is distinct from lower(sire_name)
          or lower(btrim(coalesce(existing_donor, ''))) is distinct from lower(donor_name)
        then
          if idem_key is null then
            raise exception 'recip_name_conflict';
          end if;
        end if;
      elsif coalesce(p_reuse_horse, false) is not true then
        raise exception 'recip_reuse_required';
      end if;
    else
      saddle := 0;
      if tag_number ~ '^[0-9]{1,2}$' then
        saddle := tag_number::integer;
      end if;
      inventory := jsonb_build_object(
        'horseName', horse_name,
        'breed', 'Not recorded',
        'age', 0,
        'sex', 'Mare',
        'status', 'Active',
        'ownership', 'stable',
        'clientName', '',
        'clientUserId', null,
        'billingClientId', p_billing_client_id,
        'stable', 'Stable',
        'valueUsd', 0,
        'acquiredAt', coalesce(p_arrived_on, current_date)::text,
        'saddlecloth', saddle,
        'silksColor', '#365b43',
        'coatColor', '#704a32',
        'maneColor', '#2f261e',
        'blaze', false,
        'foalingRecip', true,
        'collarNumber', nullif(tag_number, '')
      );
      insert into public.member_horses (stable_id, created_by, inventory, tracking)
      values (
        p_stable_id,
        p_created_by,
        inventory,
        jsonb_build_object(
          'status', 'Resting',
          'condition', 0,
          'trainer', '',
          'jockey', '',
          'form', '',
          'lastWorkout', '',
          'nextRace', null,
          'location', stay_location
        )
      )
      returning * into horse;
      horse_id := horse.id;
      created_horse := true;
    end if;
  end if;

  if p_donor_horse_id is not null and p_donor_horse_id = horse_id then
    raise exception 'recip_donor_is_recip';
  end if;

  if stay_id is null then
    select * into stay
    from public.repro_boarding_stays
    where stable_id = p_stable_id
      and member_horse_id = horse_id
      and departed_on is null
    for update;
    if found then
      stay_id := stay.id;
    end if;
  end if;

  if stay_id is not null and stay.departed_on is not null then
    raise exception 'recip_stay_closed';
  end if;

  if stay_id is null then
    if p_day_rate_cents is null or p_day_rate_cents < 0 then
      raise exception 'recip_rate_required';
    end if;
    if p_settled_through is not null and p_settled_through < coalesce(p_arrived_on, current_date) then
      raise exception 'recip_settled_before_arrival';
    end if;
    insert into public.repro_boarding_stays (
      stable_id, member_horse_id, location_name, billing_client_id,
      arrived_on, day_rate_cents, billed_through, notes, created_by, recip_idempotency_key
    ) values (
      p_stable_id,
      horse_id,
      stay_location,
      p_billing_client_id,
      coalesce(p_arrived_on, current_date),
      p_day_rate_cents,
      p_settled_through,
      nullif(p_notes, ''),
      p_created_by,
      idem_key
    )
    returning * into stay;
    stay_id := stay.id;
    created_stay := true;
  else
    update public.repro_boarding_stays
    set
      billing_client_id = coalesce(p_billing_client_id, billing_client_id),
      notes = case when p_notes is null then notes else nullif(p_notes, '') end,
      recip_idempotency_key = coalesce(idem_key, recip_idempotency_key),
      updated_at = now()
    where id = stay_id
    returning * into stay;
  end if;

  select exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'repro_mares' and column_name = 'provider_name'
  ) into has_provider;

  select * into mare
  from public.repro_mares
  where stable_id = p_stable_id and member_horse_id = horse_id
  for update;
  if found then
    mare_id := mare.id;
    update public.repro_mares
    set
      role = case when role in ('donor', 'both') then 'both' else 'recip' end,
      reproductive_status = case when reproductive_status = 'foal_watch' then 'foal_watch' else 'in_foal' end,
      recip_status = 'pregnant',
      recip_sync_date = coalesce(p_transfer_date, recip_sync_date),
      billing_client_id = coalesce(p_billing_client_id, billing_client_id),
      updated_at = now()
    where id = mare_id
    returning * into mare;
  else
    insert into public.repro_mares (
      stable_id, member_horse_id, role, reproductive_status, recip_status,
      recip_sync_date, billing_client_id, created_by
    ) values (
      p_stable_id, horse_id, 'recip', 'in_foal', 'pregnant',
      p_transfer_date, p_billing_client_id, p_created_by
    )
    returning * into mare;
    mare_id := mare.id;
  end if;

  if has_provider and p_provider_name is not null and btrim(p_provider_name) <> '' then
    update public.repro_mares
    set
      service_mode = 'outsourced',
      provider_name = left(btrim(p_provider_name), 120),
      location_name = stay_location,
      updated_at = now()
    where id = mare_id;
  end if;

  update public.repro_boarding_stays
  set repro_mare_id = mare_id, updated_at = now()
  where id = stay_id
  returning * into stay;

  conception := p_conception_date;
  if conception is null and p_transfer_date is not null then
    conception := p_transfer_date - 7;
  end if;
  if conception is null and p_expected_foaling_date is not null then
    conception := p_expected_foaling_date - 340;
  end if;
  expected := coalesce(p_expected_foaling_date, case when conception is null then null else conception + 340 end);
  watch := case
    when expected is not null then expected - 20
    when conception is not null then conception + 320
    else null
  end;

  transfer_id := null;
  if p_donor_horse_id is not null then
    select t.id into transfer_id
    from public.repro_embryo_transfers t
    where t.stable_id = p_stable_id
      and t.recip_horse_id = horse_id
      and t.donor_horse_id = p_donor_horse_id
      and t.outcome in ('transferred', 'pregnant', 'pending')
    order by t.created_at desc
    limit 1;
    if transfer_id is null then
      insert into public.repro_embryo_transfers (
        stable_id, donor_horse_id, transfer_type, transfer_date, recip_horse_id,
        outcome, notes, created_by
      ) values (
        p_stable_id, p_donor_horse_id, 'fresh', p_transfer_date, horse_id,
        'pregnant', '', p_created_by
      )
      returning id into transfer_id;
    else
      update public.repro_embryo_transfers
      set
        transfer_date = coalesce(p_transfer_date, transfer_date),
        outcome = 'pregnant',
        updated_at = now()
      where id = transfer_id;
    end if;
  end if;

  select * into pregnancy
  from public.repro_pregnancies
  where stable_id = p_stable_id
    and carrying_horse_id = horse_id
    and status in ('in_foal', 'foal_watch')
  order by updated_at desc
  limit 1
  for update;
  if found then
    pregnancy_id := pregnancy.id;
    update public.repro_pregnancies
    set
      donor_horse_id = case
        when coalesce(p_donor_horse_sent, false) then p_donor_horse_id
        when lower(btrim(donor_mare_name)) is distinct from lower(donor_name) then null
        else donor_horse_id
      end,
      donor_mare_name = donor_name,
      stallion_id = case
        when coalesce(p_stallion_id_sent, false) then p_stallion_id
        when lower(btrim(stallion_name)) is distinct from lower(sire_name) then null
        else stallion_id
      end,
      stallion_name = sire_name,
      embryo_transfer_id = case
        when transfer_id is not null then transfer_id
        when coalesce(p_donor_horse_sent, false) and p_donor_horse_id is null then null
        when lower(btrim(donor_mare_name)) is distinct from lower(donor_name) then null
        else embryo_transfer_id
      end,
      conception_date = case when dates_sent and conception is not null then conception else conception_date end,
      expected_foaling_date = case
        when p_expected_foaling_date is not null then p_expected_foaling_date
        when dates_sent and expected is not null then expected
        else expected_foaling_date
      end,
      foal_watch_start_date = case
        when dates_sent and watch is not null then watch
        else foal_watch_start_date
      end,
      transfer_date = case when p_transfer_date is not null then p_transfer_date else transfer_date end,
      updated_at = now()
    where id = pregnancy_id
    returning * into pregnancy;
  else
    if conception is null or expected is null or watch is null then
      raise exception 'recip_dates_required';
    end if;
    insert into public.repro_pregnancies (
      stable_id, carrying_horse_id, donor_horse_id, donor_mare_name,
      stallion_id, stallion_name, embryo_transfer_id, conception_date,
      expected_foaling_date, foal_watch_start_date, transfer_date, status,
      notes, created_by
    ) values (
      p_stable_id, horse_id,
      case when coalesce(p_donor_horse_sent, false) then p_donor_horse_id else p_donor_horse_id end,
      donor_name,
      case when coalesce(p_stallion_id_sent, false) then p_stallion_id else p_stallion_id end,
      sire_name, transfer_id, conception,
      expected, watch, p_transfer_date, 'in_foal',
      '', p_created_by
    )
    returning * into pregnancy;
    pregnancy_id := pregnancy.id;
  end if;

  return jsonb_build_object(
    'createdHorse', created_horse,
    'createdStay', created_stay,
    'deduplicated', created_stay = false and created_horse = false,
    'horseId', horse_id,
    'mareId', mare_id,
    'pregnancyId', pregnancy_id,
    'stayId', stay_id,
    'transferId', transfer_id
  );
end;
$$;

revoke all on function public.repro_check_in_foaling_recip(uuid, uuid, uuid, uuid, text, text, uuid, integer, date, text, text, text, text, uuid, uuid, date, date, date, text, date, text, boolean, boolean, boolean) from public, anon, authenticated, service_role;
grant execute on function public.repro_check_in_foaling_recip(uuid, uuid, uuid, uuid, text, text, uuid, integer, date, text, text, text, text, uuid, uuid, date, date, date, text, date, text, boolean, boolean, boolean) to service_role;

create or replace function public.repro_undo_foaling_recip(
  p_stable_id uuid,
  p_stay_id uuid
) returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  stay public.repro_boarding_stays%rowtype;
  mare public.repro_mares%rowtype;
begin
  if p_stable_id is null or p_stay_id is null then
    raise exception 'stay_not_found';
  end if;
  select * into stay
  from public.repro_boarding_stays
  where id = p_stay_id and stable_id = p_stable_id
  for update;
  if not found then
    raise exception 'stay_not_found';
  end if;
  if stay.departed_on is not null then
    raise exception 'recip_stay_closed';
  end if;

  update public.repro_pregnancies
  set
    donor_horse_id = null,
    donor_mare_name = '',
    embryo_transfer_id = null,
    transfer_date = null,
    updated_at = now()
  where stable_id = p_stable_id
    and carrying_horse_id = stay.member_horse_id
    and status in ('in_foal', 'foal_watch');

  select * into mare
  from public.repro_mares
  where stable_id = p_stable_id and member_horse_id = stay.member_horse_id
  for update;
  if found then
    update public.repro_mares
    set
      role = case when role = 'both' then 'donor' when role = 'recip' then 'broodmare' else role end,
      recip_status = case when role in ('recip', 'both') then null else recip_status end,
      updated_at = now()
    where id = mare.id;
  end if;

  return jsonb_build_object('stayId', stay.id, 'horseId', stay.member_horse_id);
end;
$$;

revoke all on function public.repro_undo_foaling_recip(uuid, uuid) from public, anon, authenticated, service_role;
grant execute on function public.repro_undo_foaling_recip(uuid, uuid) to service_role;

notify pgrst, 'reload schema';
commit;
