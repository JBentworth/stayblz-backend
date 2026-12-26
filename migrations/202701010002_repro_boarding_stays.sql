-- Foaling day-rate boarding stays. Apply after 202612310001 and 202612310006.
-- Writes board and service charges into Barn Office billing_charges. Does not use barn_day_rates.
-- Deploy does not apply this file. Safe to re-run. Removes no data.
-- stable_id references member_stables, matching every other barn table.
begin;

create table if not exists public.repro_boarding_stays (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid not null references public.member_stables(id) on delete cascade,
  member_horse_id uuid not null references public.member_horses(id) on delete cascade,
  repro_mare_id uuid references public.repro_mares(id) on delete set null,
  location_name text not null default 'Wyoming Ranch'
    check (char_length(btrim(location_name)) between 1 and 120),
  billing_client_id uuid references public.billing_clients(id) on delete set null,
  arrived_on date not null default current_date,
  departed_on date,
  day_rate_cents integer not null check (day_rate_cents >= 0),
  billed_through date,
  notes text check (notes is null or char_length(notes) <= 4000),
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (departed_on is null or departed_on >= arrived_on),
  check (billed_through is null or billed_through >= arrived_on),
  check (departed_on is null or billed_through is null or billed_through <= departed_on)
);
create index if not exists repro_boarding_stays_stable
  on public.repro_boarding_stays (stable_id, arrived_on desc);
create index if not exists repro_boarding_stays_horse
  on public.repro_boarding_stays (stable_id, member_horse_id, arrived_on desc);
create index if not exists repro_boarding_stays_client
  on public.repro_boarding_stays (billing_client_id)
  where billing_client_id is not null;
create unique index if not exists repro_boarding_stays_one_open
  on public.repro_boarding_stays (stable_id, member_horse_id)
  where departed_on is null;

alter table public.billing_charges
  add column if not exists boarding_stay_id uuid references public.repro_boarding_stays(id) on delete set null;
create index if not exists billing_charges_boarding_stay
  on public.billing_charges (boarding_stay_id);
create index if not exists billing_charges_stable_horse_status
  on public.billing_charges (stable_id, horse_id, status);

alter table public.repro_boarding_stays enable row level security;
revoke all on public.repro_boarding_stays from public, anon, authenticated;
grant select, insert, update, delete on public.repro_boarding_stays to service_role;

-- One locked stay row: insert a single board charge and advance billed_through together.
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

notify pgrst, 'reload schema';
commit;
