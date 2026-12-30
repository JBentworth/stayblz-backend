-- Drops foaling recip check-in added by 202701070001.
-- Restores the previous board-charge description. Apply only after this API no
-- longer writes donor_mare_name, and only with approval.
begin;

drop function if exists public.repro_undo_foaling_recip(uuid, uuid);
drop function if exists public.repro_check_in_foaling_recip(uuid, uuid, uuid, uuid, text, text, uuid, integer, date, text, text, text, text, uuid, uuid, date, date, date, text, date, text, boolean, boolean, boolean);
drop function if exists public.repro_check_in_foaling_recip(uuid, uuid, uuid, uuid, text, text, uuid, integer, date, text, text, text, text, uuid, uuid, date, date, text);

-- Restore the board charge function from 202701010002.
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

  description := left(
    'Foaling board — ' || stay.location_name || ' (' ||
    months[extract(month from start_on)::int] || ' ' || extract(day from start_on)::int || '–' ||
    months[extract(month from end_on)::int] || ' ' || extract(day from end_on)::int || ', ' ||
    days::text || case when days = 1 then ' day)' else ' days)' end,
    200
  );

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

drop index if exists public.repro_boarding_stays_recip_idempotency;
alter table public.repro_boarding_stays drop constraint if exists repro_boarding_stays_recip_idempotency_key_check;
alter table public.repro_boarding_stays drop column if exists recip_idempotency_key;

alter table public.repro_pregnancies drop constraint if exists repro_pregnancies_donor_mare_name_check;
alter table public.repro_pregnancies drop column if exists transfer_date;
alter table public.repro_pregnancies drop column if exists donor_mare_name;

notify pgrst, 'reload schema';
commit;
