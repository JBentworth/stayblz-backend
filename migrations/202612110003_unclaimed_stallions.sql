-- Unclaimed stallion listings. Stayblz can publish stallions that stand at farms which are not on
-- Stayblz yet. A farm is one shared record (name, phone, email, website) used by every horse that
-- stands there, so the farm claims all of them at once.
--
-- Claimed listings already in the table stay claimed: owner_id, the ownership attestation and
-- breeding-request chats are unchanged. Unclaimed rows have no owner. Breeding requests for them are
-- held (no chat to the admin who posted them) and handed to the farm when a claim is approved.
--
-- Apply after 202612110002_horse_papers.sql. Safe to run again.
--
-- Bulk import matches a horse by breed + registration number when a number is present (and the
-- registry, when both sides have one), otherwise by breed + registered name + year of birth.
-- A re-import updates an unclaimed listing in place. A claimed listing is left completely alone.
begin;

-- ---------- Farms ----------

create table if not exists public.stallion_farms (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(btrim(name)) between 1 and 80 and name !~ '[<>]'),
  -- stallion_key(name). Platform farms match on this plus region, so "Lazy E Ranch" is one farm.
  name_key text not null check (length(name_key) between 1 and 80),
  phone text not null default '' check (phone = '' or phone ~ '^[0-9+().[:space:]-]{7,40}$'),
  email text not null default '' check (email = '' or (length(email) <= 120 and email ~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$')),
  website text not null default '' check (website = '' or (length(website) <= 300 and website ~ '^https?://')),
  location text not null default '' check (length(location) <= 80),
  region text not null default '' check (region = '' or region ~ '^[A-Z]{2}(-[A-Z]{2})?$'),
  -- platform: created from a public roster. member: created by someone listing their own stallion.
  origin text not null check (origin in ('platform', 'member')),
  -- Set when a claim is approved (platform) or when a member creates the farm (member).
  owner_id uuid references public.accounts(id) on delete set null,
  claimed_at timestamptz,
  created_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists stallion_farms_platform_key
  on public.stallion_farms (name_key, region) where origin = 'platform';
create unique index if not exists stallion_farms_member_key
  on public.stallion_farms (owner_id, name_key, region) where origin = 'member';

-- ---------- Claims ----------
-- One row per attempt. scope 'farm' covers every unclaimed stallion at that farm.
-- scope 'stallion' covers one horse and does not take the farm's other horses.
-- Pending is exclusive: one open farm claim per farm, one open stallion claim per horse,
-- and a pending farm claim blocks new stallion claims there (and the other way round).

create table if not exists public.stallion_claims (
  id uuid primary key default gen_random_uuid(),
  scope text not null check (scope in ('farm', 'stallion')),
  farm_id uuid references public.stallion_farms(id) on delete cascade,
  stallion_id uuid references public.stallions(id) on delete cascade,
  claimant_id uuid not null references public.accounts(id) on delete cascade,
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected', 'withdrawn')),
  contact_name text not null check (length(btrim(contact_name)) between 2 and 120),
  role_at_farm text not null check (length(btrim(role_at_farm)) between 2 and 80),
  phone text not null default '' check (length(phone) <= 40),
  email text not null default '' check (length(email) <= 120),
  website text not null default '' check (length(website) <= 300),
  note text not null default '' check (length(note) <= 1000),
  evidence text not null default '' check (length(evidence) <= 1000),
  attested_at timestamptz not null,
  decided_by uuid,
  decided_at timestamptz,
  decision_note text not null default '' check (length(decision_note) <= 500),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (
    (scope = 'farm' and farm_id is not null and stallion_id is null)
    or (scope = 'stallion' and stallion_id is not null)
  ),
  check (phone <> '' or email <> '' or length(btrim(evidence)) > 0)
);

create unique index if not exists stallion_claims_one_pending_farm
  on public.stallion_claims (farm_id) where status = 'pending' and scope = 'farm';
create unique index if not exists stallion_claims_one_pending_stallion
  on public.stallion_claims (stallion_id) where status = 'pending' and scope = 'stallion';
create index if not exists stallion_claims_farm on public.stallion_claims (farm_id, created_at desc);
create index if not exists stallion_claims_claimant on public.stallion_claims (claimant_id, created_at desc);
create index if not exists stallion_claims_status on public.stallion_claims (status, created_at desc);

-- ---------- Stallion columns ----------

alter table public.stallions add column if not exists claimed boolean not null default true;
alter table public.stallions add column if not exists posted_by uuid;
alter table public.stallions add column if not exists acquired_by_claim boolean not null default false;
alter table public.stallions add column if not exists farm_id uuid references public.stallion_farms(id) on delete set null;
alter table public.stallions add column if not exists source text not null default '' ;
alter table public.stallions add column if not exists source_url text not null default '';
alter table public.stallions add column if not exists source_updated_at timestamptz;

alter table public.stallions drop constraint if exists stallions_source_check;
alter table public.stallions add constraint stallions_source_check
  check (length(source) <= 200 and source !~ '[<>]' and length(source_url) <= 300 and (source_url = '' or source_url ~ '^https?://'));

alter table public.stallions alter column owner_id drop not null;
alter table public.stallions alter column owner_confirmed_at drop not null;

do $$
declare c name;
begin
  select con.conname into c from pg_constraint con
   where con.conrelid = 'public.stallions'::regclass and con.contype = 'c'
     and pg_get_constraintdef(con.oid) like '%owner_name%'
     and con.conname <> 'stallions_claim_owner_check';
  if c is not null then execute format('alter table public.stallions drop constraint %I', c); end if;
end $$;

alter table public.stallions drop constraint if exists stallions_owner_name_check;
alter table public.stallions add constraint stallions_owner_name_check check (length(owner_name) <= 120);
alter table public.stallions drop constraint if exists stallions_claim_owner_check;
alter table public.stallions add constraint stallions_claim_owner_check check (
  (claimed and owner_id is not null and owner_confirmed_at is not null and length(btrim(owner_name)) >= 1)
  or (not claimed and owner_id is null)
);

update public.stallions set posted_by = owner_id where posted_by is null and owner_id is not null;

-- Public rosters include stallions foaled well before 1980 (the old form limit).
do $$
declare c name;
begin
  for c in
    select con.conname from pg_constraint con
     where con.conrelid = 'public.stallions'::regclass and con.contype = 'c'
       and pg_get_constraintdef(con.oid) ilike '%foaled_year%'
  loop
    execute format('alter table public.stallions drop constraint %I', c);
  end loop;
  for c in
    select con.conname from pg_constraint con
     where con.conrelid = 'public.stallions'::regclass and con.contype = 'c'
       and pg_get_constraintdef(con.oid) ilike '%first_season%'
  loop
    execute format('alter table public.stallions drop constraint %I', c);
  end loop;
end $$;
alter table public.stallions drop constraint if exists stallions_foaled_year_check;
alter table public.stallions add constraint stallions_foaled_year_check
  check (foaled_year is null or foaled_year between 1900 and 2100);
alter table public.stallions drop constraint if exists stallions_first_season_check;
alter table public.stallions add constraint stallions_first_season_check
  check (first_season is null or first_season between 1900 and 2100);

-- Existing claimed listings with a farm name get a member farm they own, so contact fields have a home.
insert into public.stallion_farms (name, name_key, location, region, origin, owner_id, claimed_at, created_by)
select distinct on (s.owner_id, public.stallion_key(s.farm), s.region)
  btrim(s.farm), public.stallion_key(s.farm), s.location, s.region, 'member', s.owner_id, coalesce(s.owner_confirmed_at, s.created_at), s.owner_id
from public.stallions s
where s.owner_id is not null and length(public.stallion_key(s.farm)) >= 1
order by s.owner_id, public.stallion_key(s.farm), s.region, s.created_at
on conflict (owner_id, name_key, region) where origin = 'member' do nothing;

update public.stallions s set farm_id = f.id
from public.stallion_farms f
where s.farm_id is null and s.owner_id is not null and f.origin = 'member' and f.owner_id = s.owner_id
  and f.name_key = public.stallion_key(s.farm) and f.region = s.region;

create index if not exists stallions_farm on public.stallions (farm_id) where farm_id is not null;
create index if not exists stallions_unclaimed on public.stallions (created_at desc) where not claimed;
create index if not exists stallions_reg_identity on public.stallions (breed, lower(registration)) where registration <> '';
create index if not exists stallions_name_identity on public.stallions (breed, public.stallion_key(name), foaled_year) where foaled_year is not null;

-- ---------- Held breeding requests ----------
-- status 'held': the farm is not on Stayblz, so the request is saved and not sent as a chat.
-- owner_id stays empty until a claim is approved, which moves held requests to 'new'.

do $$
declare c name;
begin
  for c in
    select con.conname from pg_constraint con
     where con.conrelid = 'public.stallion_inquiries'::regclass and con.contype = 'c'
       and pg_get_constraintdef(con.oid) ilike '%talking%'
  loop
    execute format('alter table public.stallion_inquiries drop constraint %I', c);
  end loop;
end $$;

alter table public.stallion_inquiries drop constraint if exists stallion_inquiries_status_check;
alter table public.stallion_inquiries add constraint stallion_inquiries_status_check
  check (status in ('new', 'talking', 'booked', 'declined', 'closed', 'held'));
alter table public.stallion_inquiries alter column owner_id drop not null;
alter table public.stallion_inquiries drop constraint if exists stallion_inquiries_held_owner_check;
alter table public.stallion_inquiries add constraint stallion_inquiries_held_owner_check check (
  (status = 'held' and owner_id is null) or (status <> 'held' and owner_id is not null)
);
create index if not exists stallion_inquiries_held on public.stallion_inquiries (stallion_id) where status = 'held';

do $$
declare t text;
begin
  foreach t in array array['stallion_farms', 'stallion_claims'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
  end loop;
end $$;

-- ---------- Reading ----------

create or replace function public.stallion_farm_contact(p_farm uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(
    (select jsonb_build_object(
        'id', f.id, 'name', f.name, 'phone', f.phone, 'email', f.email, 'website', f.website,
        'location', f.location, 'region', f.region, 'claimed', f.owner_id is not null)
     from public.stallion_farms f where f.id = p_farm),
    jsonb_build_object('id', null, 'name', '', 'phone', '', 'email', '', 'website', '', 'location', '', 'region', '', 'claimed', false))
$$;

create or replace function public.stallion_card(s public.stallions, p_viewer uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('id', s.id, 'name', s.name, 'breed', s.breed, 'foaled', s.foaled_year, 'color', s.color,
    'heightIn', s.height_in, 'country', s.country,
    'sire', coalesce(s.pedigree ->> 's', ''), 'dam', coalesce(s.pedigree ->> 'd', ''), 'damSire', coalesce(s.pedigree ->> 'ds', ''),
    'farm', s.farm, 'location', s.location, 'region', s.region, 'seasonYear', s.season_year,
    'fee', s.fee_cents, 'feeCurrency', s.fee_currency, 'feeTerms', s.fee_terms, 'availability', s.availability,
    'methods', to_jsonb(s.methods), 'firstSeason', s.first_season,
    'ownerName', case when s.claimed then s.owner_name else '' end,
    'raceRecord', s.race_record,
    'featured', coalesce(s.featured_until > now(), false),
    'saves', (select count(*) from public.stallion_saves v where v.stallion_id = s.id),
    'saved', p_viewer is not null and exists (select 1 from public.stallion_saves v where v.stallion_id = s.id and v.account_id = p_viewer),
    'mine', p_viewer is not null and s.claimed and s.owner_id = p_viewer,
    'status', s.status,
    'unclaimed', not s.claimed,
    'listedBy', case when s.claimed then 'owner' else 'stayblz' end,
    'claimPending', not s.claimed and (
      exists (select 1 from public.stallion_claims c where c.status = 'pending' and c.scope = 'stallion' and c.stallion_id = s.id)
      or (s.farm_id is not null and exists (select 1 from public.stallion_claims c where c.status = 'pending' and c.scope = 'farm' and c.farm_id = s.farm_id))),
    'farmContact', public.stallion_farm_contact(s.farm_id) || case when s.farm_id is null
      then jsonb_build_object('name', s.farm, 'location', s.location, 'region', s.region) else '{}'::jsonb end,
    'source', s.source, 'sourceUrl', s.source_url, 'sourceUpdatedAt', s.source_updated_at,
    'cover', (select jsonb_build_object('id', f.id, 'kind', f.kind, 'poster', f.poster_key is not null)
              from public.stallion_files f where f.stallion_id = s.id and f.kind in ('photo', 'video')
              order by f.position, f.created_at limit 1),
    'photoCount', (select count(*) from public.stallion_files f where f.stallion_id = s.id and f.kind = 'photo'),
    'videoCount', (select count(*) from public.stallion_files f where f.stallion_id = s.id and f.kind = 'video'),
    'publishedAt', s.published_at, 'updatedAt', s.updated_at)
$$;

create or replace function public.stallion_profile(p_id uuid, p_viewer uuid, p_staff boolean) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare s public.stallions; own boolean; racing jsonb := null;
begin
  select * into s from public.stallions where id = p_id;
  if not found then return null; end if;
  own := p_viewer is not null and s.claimed and s.owner_id = p_viewer;
  if s.status <> 'published' and not own and not coalesce(p_staff, false) then return null; end if;
  if s.racing_horse_id is not null and public.racing_horse_public(s.racing_horse_id) then
    select public.stallion_progeny_json(array[h.id]) || jsonb_build_object('id', h.id, 'name', h.name, 'foaled', h.foaled_year,
        'sire', h.sire, 'dam', h.dam, 'damSire', h.dam_sire)
      into racing from public.racing_horses h where h.id = s.racing_horse_id;
  end if;
  return public.stallion_card(s, p_viewer) || jsonb_build_object(
    'registry', s.registry, 'registration', s.registration, 'feeNote', s.fee_note, 'bookingFee', s.booking_fee_cents,
    'shippingNote', s.shipping_note, 'programs', s.programs, 'pedigree', s.pedigree, 'highlights', to_jsonb(s.highlights),
    'genetics', s.genetics, 'fertilityRate', s.fertility_rate, 'fertilityNote', s.fertility_note, 'description', s.description,
    'inquiriesOpen', s.inquiries_open, 'racingHorseId', s.racing_horse_id, 'racing', racing,
    'hiddenReason', case when own or coalesce(p_staff, false) then s.hidden_reason else '' end,
    'featuredUntil', case when own then s.featured_until end,
    'claim', jsonb_build_object(
      'pending', not s.claimed and (
        exists (select 1 from public.stallion_claims c where c.status = 'pending' and c.scope = 'stallion' and c.stallion_id = s.id)
        or (s.farm_id is not null and exists (select 1 from public.stallion_claims c where c.status = 'pending' and c.scope = 'farm' and c.farm_id = s.farm_id))),
      'mine', case when p_viewer is null then null else (
        select jsonb_build_object('id', c.id, 'status', c.status, 'scope', c.scope, 'createdAt', c.created_at)
        from public.stallion_claims c
        where c.claimant_id = p_viewer
          and ((c.scope = 'stallion' and c.stallion_id = s.id)
            or (c.scope = 'farm' and s.farm_id is not null and c.farm_id = s.farm_id))
        order by case c.status when 'pending' then 0 when 'approved' then 1 when 'rejected' then 2 else 3 end, c.created_at desc
        limit 1) end),
    'media', coalesce((select jsonb_agg(jsonb_build_object('id', f.id, 'kind', f.kind, 'width', f.width, 'height', f.height,
        'duration', f.duration_seconds, 'poster', f.poster_key is not null) order by f.position, f.created_at)
      from public.stallion_files f where f.stallion_id = s.id and f.kind in ('photo', 'video')), '[]'::jsonb),
    'documents', coalesce((select jsonb_agg(jsonb_build_object('id', f.id, 'name', f.file_name, 'size', f.size_bytes)
        order by f.position, f.created_at)
      from public.stallion_files f where f.stallion_id = s.id and f.kind = 'document'), '[]'::jsonb),
    'offspring', public.stallion_offspring(s.name),
    'owner', case when own then jsonb_build_object(
      'views30', coalesce((select sum(w.views) from public.stallion_views w where w.stallion_id = s.id and w.day > current_date - 30), 0),
      'requests', (select count(*) from public.stallion_inquiries i where i.stallion_id = s.id),
      'newRequests', (select count(*) from public.stallion_inquiries i where i.stallion_id = s.id and i.status = 'new')) end);
end $$;

-- A farm's public page: contact, whether a claim is waiting, and its published stallions.
create or replace function public.stallion_farm_page(p_id uuid, p_viewer uuid, p_staff boolean, p_page integer) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare f public.stallion_farms; v_page integer := greatest(0, least(coalesce(p_page, 0), 200)); v_size constant integer := 60;
  v_total integer; v_rows jsonb;
begin
  select * into f from public.stallion_farms where id = p_id;
  if not found then return null; end if;
  with ordered as (
    select s.id, row_number() over (order by s.name, s.id) as rn, count(*) over () as total_n
    from public.stallions s where s.farm_id = f.id and s.status = 'published'
  )
  select coalesce(max(o.total_n), 0)::integer,
    coalesce(jsonb_agg(public.stallion_card(st, p_viewer) order by o.rn)
      filter (where o.rn > v_page * v_size and o.rn <= (v_page + 1) * v_size), '[]'::jsonb)
    into v_total, v_rows
  from ordered o join public.stallions st on st.id = o.id;
  return jsonb_build_object(
    'id', f.id, 'name', f.name, 'phone', f.phone, 'email', f.email, 'website', f.website,
    'location', f.location, 'region', f.region,
    'claimed', f.owner_id is not null,
    'listedBy', case when f.owner_id is null then 'stayblz' else 'owner' end,
    'canEdit', coalesce(p_staff, false) or (p_viewer is not null and f.owner_id = p_viewer),
    'claimPending', exists (select 1 from public.stallion_claims c where c.farm_id = f.id and c.scope = 'farm' and c.status = 'pending'),
    'unclaimedStallions', (select count(*) from public.stallions s where s.farm_id = f.id and not s.claimed and s.status = 'published'),
    'mine', case when p_viewer is null then null else (
      select jsonb_build_object('id', c.id, 'status', c.status, 'scope', c.scope, 'createdAt', c.created_at)
      from public.stallion_claims c
      where c.claimant_id = p_viewer and c.scope = 'farm' and c.farm_id = f.id
      order by case c.status when 'pending' then 0 when 'approved' then 1 when 'rejected' then 2 else 3 end, c.created_at desc
      limit 1) end,
    'stallions', v_rows, 'total', v_total, 'page', v_page, 'more', v_total > (v_page + 1) * v_size);
end $$;

-- Drafts and hidden unclaimed listings, for admins. p_q matches name, farm or registration number.
create or replace function public.stallions_unclaimed(p_q text, p_page integer) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_q text := nullif(replace(replace(replace(left(btrim(coalesce(p_q, '')), 60), '\', '\\'), '%', '\%'), '_', '\_'), '');
  v_page integer := greatest(0, least(coalesce(p_page, 0), 200));
  v_size constant integer := 50;
  v_total integer; v_rows jsonb;
begin
  with ordered as (
    select s.id, row_number() over (order by s.created_at desc, s.id) as rn, count(*) over () as total_n
    from public.stallions s
    where not s.claimed
      and (v_q is null or s.name ilike '%' || v_q || '%' or s.farm ilike '%' || v_q || '%' or s.registration ilike '%' || v_q || '%')
  )
  select coalesce(max(o.total_n), 0)::integer,
    coalesce(jsonb_agg(public.stallion_card(st, null) order by o.rn)
      filter (where o.rn > v_page * v_size and o.rn <= (v_page + 1) * v_size), '[]'::jsonb)
    into v_total, v_rows
  from ordered o join public.stallions st on st.id = o.id;
  return jsonb_build_object('stallions', v_rows, 'total', v_total, 'page', v_page, 'more', v_total > (v_page + 1) * v_size);
end $$;

-- ---------- Breeding requests ----------
-- Unclaimed: store the request and return the farm's contact. Do not open a chat with the poster.
-- Claimed: unchanged (the owner's Stayblz Chat, tracked on both sides).

create or replace function public.stallion_inquiry(p_user uuid, p_display text, p_stallion uuid, p_snapshot jsonb,
  p_body text, p_client uuid, p_mare jsonb, p_season integer, p_method text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare s public.stallions; conv uuid; msg jsonb; req public.stallion_inquiries; farm jsonb;
begin
  select * into req from public.stallion_inquiries where client_id = p_client and sender_id = p_user;
  if found then
    farm := case when req.status = 'held' then (select public.stallion_farm_contact(st.farm_id) from public.stallions st where st.id = req.stallion_id) end;
    return jsonb_build_object('conversationId', req.conversation_id, 'requestId', req.id, 'messageId', req.message_id,
      'replayed', true, 'held', req.status = 'held', 'farm', farm);
  end if;
  select * into s from public.stallions where id = p_stallion;
  if not found or s.status <> 'published' then raise exception 'stallion_not_found'; end if;
  if s.owner_id = p_user then raise exception 'self'; end if;
  if not s.inquiries_open or s.availability = 'closed' then raise exception 'requests_closed'; end if;
  if p_snapshot is null or jsonb_typeof(p_snapshot) <> 'object' or p_snapshot ->> 'id' <> p_stallion::text then
    raise exception 'invalid_stallion';
  end if;
  if not s.claimed or s.owner_id is null then
    insert into public.stallion_inquiries (stallion_id, stallion_name, owner_id, sender_id, sender_name,
      client_id, mare, season_year, method, message, status)
    values (s.id, s.name, null, p_user, left(coalesce(nullif(btrim(p_display), ''), 'Stayblz member'), 120),
      p_client, coalesce(p_mare, '{}'::jsonb), p_season, coalesce(p_method, ''), left(coalesce(p_body, ''), 1000), 'held')
    returning * into req;
    return jsonb_build_object('conversationId', null, 'requestId', req.id, 'replayed', false, 'held', true,
      'farm', public.stallion_farm_contact(s.farm_id));
  end if;
  conv := public.chat_start_direct_user(p_user, p_display, s.owner_id);
  update public.personal_conversations set requested_ids = array_remove(requested_ids, s.owner_id) where id = conv;
  msg := public.chat_send('personal', p_user, null, conv, p_display, p_body, p_client, null, null, false);
  update public.personal_messages set listing = p_snapshot
   where id = (msg ->> 'id')::uuid and conversation_id = conv and listing is null;
  insert into public.stallion_inquiries (stallion_id, stallion_name, owner_id, sender_id, sender_name, conversation_id,
    message_id, client_id, mare, season_year, method, message)
  values (s.id, s.name, s.owner_id, p_user, left(coalesce(nullif(btrim(p_display), ''), 'Stayblz member'), 120), conv,
    (msg ->> 'id')::uuid, p_client, coalesce(p_mare, '{}'::jsonb), p_season, coalesce(p_method, ''), left(p_body, 1000))
  returning * into req;
  return jsonb_build_object('conversationId', conv, 'requestId', req.id, 'messageId', msg ->> 'id', 'replayed', false, 'held', false);
end $$;

create or replace function public.stallion_request_json(i public.stallion_inquiries, p_side text) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('id', i.id, 'stallionId', i.stallion_id, 'stallionName', i.stallion_name,
    'senderName', i.sender_name, 'conversationId', i.conversation_id, 'mare', i.mare, 'seasonYear', i.season_year,
    'method', i.method, 'message', i.message, 'status', i.status, 'createdAt', i.created_at, 'updatedAt', i.updated_at,
    'held', i.status = 'held',
    'unclaimed', coalesce((select not s.claimed from public.stallions s where s.id = i.stallion_id), false),
    'farmContact', coalesce((select public.stallion_farm_contact(s.farm_id) from public.stallions s where s.id = i.stallion_id),
      public.stallion_farm_contact(null)),
    'cover', (select jsonb_build_object('id', f.id, 'kind', f.kind, 'poster', f.poster_key is not null)
              from public.stallion_files f where f.stallion_id = i.stallion_id and f.kind in ('photo', 'video')
              order by f.position, f.created_at limit 1),
    'ownerName', (select case when s.claimed then s.owner_name else '' end from public.stallions s where s.id = i.stallion_id))
    || case when p_side = 'received' then jsonb_build_object('ownerNote', i.owner_note) else '{}'::jsonb end
$$;

-- ---------- Claims ----------

create or replace function public.stallion_claim_json(c public.stallion_claims) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'id', c.id, 'scope', c.scope, 'status', c.status,
    'farmId', c.farm_id, 'farmName', (select f.name from public.stallion_farms f where f.id = c.farm_id),
    'stallionId', c.stallion_id, 'stallionName', (select s.name from public.stallions s where s.id = c.stallion_id),
    'claimantId', c.claimant_id,
    'claimantName', (select left(btrim(a.first_name || ' ' || a.last_name), 120) from public.accounts a where a.id = c.claimant_id),
    'contactName', c.contact_name, 'roleAtFarm', c.role_at_farm, 'phone', c.phone, 'email', c.email, 'website', c.website,
    'note', c.note, 'evidence', c.evidence, 'attestedAt', c.attested_at, 'createdAt', c.created_at, 'updatedAt', c.updated_at,
    'decidedAt', c.decided_at, 'decisionNote', c.decision_note)
$$;

create or replace function public.stallion_claims_list(p_status text, p_claimant uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(public.stallion_claim_json(c) order by c.created_at desc), '[]'::jsonb)
  from (
    select * from public.stallion_claims c
    where (coalesce(p_status, '') = '' or c.status = p_status)
      and (p_claimant is null or c.claimant_id = p_claimant)
    order by c.created_at desc
    limit 200
  ) c
$$;

create or replace function public.stallion_claim_submit(
  p_user uuid, p_scope text, p_farm uuid, p_stallion uuid,
  p_contact_name text, p_role text, p_phone text, p_email text, p_website text, p_note text, p_evidence text
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_farm public.stallion_farms; v_stallion public.stallions; v_claim public.stallion_claims; v_farm_id uuid;
begin
  if p_scope = 'farm' then
    select * into v_farm from public.stallion_farms where id = p_farm for update;
    if not found then raise exception 'farm_not_found'; end if;
    if v_farm.owner_id = p_user then raise exception 'already_owner'; end if;
    if v_farm.owner_id is not null then raise exception 'farm_already_claimed'; end if;
    if exists (select 1 from public.stallion_claims c where c.status = 'pending' and c.scope = 'farm' and c.farm_id = v_farm.id) then
      raise exception 'farm_claim_pending';
    end if;
    if exists (select 1 from public.stallion_claims c where c.status = 'pending' and c.scope = 'stallion' and c.farm_id = v_farm.id) then
      raise exception 'stallion_claims_pending';
    end if;
    v_farm_id := v_farm.id;
  elsif p_scope = 'stallion' then
    select * into v_stallion from public.stallions where id = p_stallion for update;
    if not found then raise exception 'stallion_not_found'; end if;
    if v_stallion.owner_id = p_user then raise exception 'already_owner'; end if;
    if v_stallion.claimed then raise exception 'not_unclaimed'; end if;
    v_farm_id := v_stallion.farm_id;
    if v_farm_id is not null and exists (
      select 1 from public.stallion_claims c where c.status = 'pending' and c.scope = 'farm' and c.farm_id = v_farm_id
    ) then raise exception 'farm_claim_pending'; end if;
    if exists (select 1 from public.stallion_claims c where c.status = 'pending' and c.scope = 'stallion' and c.stallion_id = v_stallion.id) then
      raise exception 'stallion_claim_pending';
    end if;
  else
    raise exception 'bad_scope';
  end if;
  insert into public.stallion_claims (scope, farm_id, stallion_id, claimant_id, contact_name, role_at_farm, phone, email,
    website, note, evidence, attested_at)
  values (p_scope, case when p_scope = 'farm' then v_farm_id else v_farm_id end,
    case when p_scope = 'stallion' then p_stallion else null end,
    p_user, btrim(p_contact_name), btrim(p_role), coalesce(p_phone, ''), coalesce(p_email, ''), coalesce(p_website, ''),
    coalesce(p_note, ''), coalesce(p_evidence, ''), now())
  returning * into v_claim;
  return public.stallion_claim_json(v_claim);
exception
  when unique_violation then raise exception 'claim_pending';
end $$;

-- Approve transfers every still-unclaimed stallion on a farm claim (or the one horse) and releases held requests.
-- Reject records the reason and changes nothing else. A second decision is refused.
create or replace function public.stallion_claim_decide(p_actor uuid, p_claim uuid, p_decision text, p_note text, p_display text)
  returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_claim public.stallion_claims; v_display text; v_moved uuid[] := '{}'; v_senders jsonb := '[]'::jsonb;
  v_farm_name text := ''; v_count integer := 0; v_requests integer := 0; v_one uuid;
begin
  if p_decision not in ('approve', 'reject') then raise exception 'bad_decision'; end if;
  if p_decision = 'reject' and length(btrim(coalesce(p_note, ''))) < 3 then raise exception 'need_reason'; end if;
  select * into v_claim from public.stallion_claims where id = p_claim for update;
  if not found then raise exception 'claim_not_found'; end if;
  if v_claim.status <> 'pending' then raise exception 'claim_not_pending'; end if;
  if v_claim.claimant_id is null then raise exception 'claimant_gone'; end if;
  select left(coalesce(nullif(btrim(a.first_name || ' ' || a.last_name), ''), 'Stayblz member'), 120) into v_display
  from public.accounts a where a.id = v_claim.claimant_id;
  if v_display is null then v_display := 'Stayblz member'; end if;
  if p_decision = 'approve' and v_claim.scope = 'farm' then
    select name into v_farm_name from public.stallion_farms where id = v_claim.farm_id for update;
    update public.stallion_farms set owner_id = v_claim.claimant_id, claimed_at = now(), updated_at = now()
     where id = v_claim.farm_id and owner_id is null;
    if not found then raise exception 'farm_already_claimed'; end if;
    with moved as (
      update public.stallions set claimed = true, owner_id = v_claim.claimant_id, owner_name = v_display,
        owner_confirmed_at = v_claim.attested_at, acquired_by_claim = true, updated_at = now()
      where farm_id = v_claim.farm_id and not claimed
      returning id
    )
    select coalesce(array_agg(id), '{}') into v_moved from moved;
  elsif p_decision = 'approve' then
    update public.stallions set claimed = true, owner_id = v_claim.claimant_id, owner_name = v_display,
      owner_confirmed_at = v_claim.attested_at, acquired_by_claim = true, updated_at = now()
    where id = v_claim.stallion_id and not claimed
    returning id into v_one;
    if not found then raise exception 'stallion_already_claimed'; end if;
    v_moved := array[v_one];
    select coalesce(f.name, s.farm, '') into v_farm_name
    from public.stallions s left join public.stallion_farms f on f.id = s.farm_id
    where s.id = v_claim.stallion_id;
  end if;
  if p_decision = 'approve' and cardinality(v_moved) > 0 then
    with released as (
      update public.stallion_inquiries set owner_id = v_claim.claimant_id, status = 'new', updated_at = now()
       where status = 'held' and stallion_id = any (v_moved)
       returning sender_id
    )
    select coalesce(jsonb_agg(distinct sender_id), '[]'::jsonb), count(*)::integer into v_senders, v_requests from released;
  end if;
  update public.stallion_claims set status = case when p_decision = 'approve' then 'approved' else 'rejected' end,
    decided_by = p_actor, decided_at = now(), decision_note = left(btrim(coalesce(p_note, '')), 500), updated_at = now()
  where id = v_claim.id
  returning * into v_claim;
  v_count := coalesce(cardinality(v_moved), 0);
  return jsonb_build_object('claim', public.stallion_claim_json(v_claim), 'stallionIds', to_jsonb(v_moved),
    'senderIds', v_senders, 'farmName', coalesce(v_farm_name, ''), 'stallionCount', v_count, 'requestCount', v_requests);
end $$;

-- ---------- Bulk import ----------
-- One batch (the API sends a few hundred rows at a time). Matches existing horses and refuses to
-- change anything on a claimed listing. Horses new to a farm that is already claimed are created
-- as that farm's, so requests go to the farm rather than sitting on hold.
-- An advisory lock keeps two imports from inserting the same new horse.

create or replace function public.stallion_import_batch(p_actor uuid, p_rows jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_data jsonb; v_seen jsonb := '{}'::jsonb; v_results jsonb := '[]'::jsonb;
  v_row_no integer; v_name text; v_breed text; v_registry text; v_registration text; v_foaled integer;
  v_country text; v_color text; v_height integer; v_farm_name text; v_location text; v_region text; v_season integer;
  v_fee bigint; v_currency text; v_terms text; v_fee_note text; v_booking bigint; v_availability text;
  v_methods text[]; v_shipping text; v_first integer; v_programs text; v_pedigree jsonb; v_record jsonb;
  v_highlights text[]; v_genetics jsonb; v_fertility integer; v_fertility_note text; v_description text;
  v_open boolean; v_source text; v_source_url text; v_publish boolean; v_note text;
  v_reg_key text; v_name_key text; v_dup integer; v_reg_ids uuid[]; v_name_ids uuid[]; v_ids uuid[];
  v_match uuid; v_claimed boolean; v_farm_id uuid; v_farm_owner uuid; v_farm_claimed_at timestamptz; v_owner_name text;
  v_id uuid; v_status text; v_result text; v_message text; v_skip boolean;
begin
  if p_actor is null or jsonb_typeof(p_rows) <> 'array' then raise exception 'bad_import'; end if;
  perform pg_advisory_xact_lock(81420011);
  insert into public.stallion_farms as f (name, name_key, phone, email, website, location, region, origin, created_by)
  select distinct on (public.stallion_key(btrim(r.data ->> 'farm_name')), btrim(r.data ->> 'region'))
    btrim(r.data ->> 'farm_name'), public.stallion_key(btrim(r.data ->> 'farm_name')),
    left(btrim(coalesce(r.data ->> 'farm_phone', '')), 40), left(btrim(coalesce(r.data ->> 'farm_email', '')), 120),
    left(btrim(coalesce(r.data ->> 'farm_website', '')), 300), left(btrim(coalesce(r.data ->> 'location', '')), 80),
    btrim(r.data ->> 'region'), 'platform', p_actor
  from jsonb_array_elements(p_rows) r(data)
  where length(public.stallion_key(btrim(coalesce(r.data ->> 'farm_name', '')))) >= 1
  order by public.stallion_key(btrim(r.data ->> 'farm_name')), btrim(r.data ->> 'region'), (r.data ->> 'row')::int desc
  on conflict (name_key, region) where origin = 'platform'
  do update set
    name = case when f.owner_id is null then excluded.name else f.name end,
    phone = case when f.owner_id is null and excluded.phone <> '' then excluded.phone else f.phone end,
    email = case when f.owner_id is null and excluded.email <> '' then excluded.email else f.email end,
    website = case when f.owner_id is null and excluded.website <> '' then excluded.website else f.website end,
    location = case when f.owner_id is null and excluded.location <> '' then excluded.location else f.location end,
    updated_at = case when f.owner_id is null then now() else f.updated_at end;

  for v_data in select jsonb_array_elements(p_rows)
  loop
    begin
      v_row_no := coalesce((v_data ->> 'row')::int, 0);
      v_name := btrim(coalesce(v_data ->> 'name', ''));
      v_breed := btrim(coalesce(v_data ->> 'breed', ''));
      v_registry := btrim(coalesce(v_data ->> 'registry', ''));
      v_registration := btrim(coalesce(v_data ->> 'registration', ''));
      v_foaled := nullif(v_data ->> 'foaled_year', '')::integer;
      v_farm_name := btrim(coalesce(v_data ->> 'farm_name', ''));
      v_region := btrim(coalesce(v_data ->> 'region', ''));
      v_reg_key := case when v_registration <> '' then 'r:' || v_breed || ':' || lower(v_registration) else null end;
      v_name_key := case when v_foaled is not null then 'n:' || v_breed || ':' || public.stallion_key(v_name) || ':' || v_foaled::text else null end;
      v_dup := null;
      v_skip := false;
      if v_reg_key is not null and v_seen ? v_reg_key then v_dup := (v_seen ->> v_reg_key)::int; end if;
      if v_dup is null and v_name_key is not null and v_seen ? v_name_key then v_dup := (v_seen ->> v_name_key)::int; end if;
      if v_dup is not null then
        v_results := v_results || jsonb_build_object('row', v_row_no, 'status', 'duplicate', 'message', 'Same horse as row ' || v_dup || ' in this file.');
        v_skip := true;
      end if;
      if not v_skip and v_registration = '' and v_foaled is null then raise exception 'import:Add the year he was foaled or a registration number.'; end if;
      if not v_skip then
      v_publish := coalesce((v_data ->> 'publish')::boolean, false);
      v_pedigree := coalesce(v_data -> 'pedigree', '{}'::jsonb);
      v_note := coalesce(v_data ->> 'message', '');
      if v_publish and (coalesce(v_pedigree ->> 's', '') = '' or coalesce(v_pedigree ->> 'd', '') = '') then
        v_publish := false;
        if v_note = '' then v_note := 'Saved as a draft because his sire and dam are missing.'; end if;
      end if;
      if v_registration <> '' then
        select coalesce(array_agg(s.id), '{}'::uuid[]) into v_reg_ids from public.stallions s
         where s.breed = v_breed and lower(s.registration) = lower(v_registration)
           and (v_registry = '' or s.registry = '' or lower(s.registry) = lower(v_registry));
      else v_reg_ids := '{}'::uuid[]; end if;
      if v_foaled is not null then
        select coalesce(array_agg(s.id), '{}'::uuid[]) into v_name_ids from public.stallions s
         where s.breed = v_breed and s.foaled_year = v_foaled and public.stallion_key(s.name) = public.stallion_key(v_name);
      else v_name_ids := '{}'::uuid[]; end if;
      select coalesce(array_agg(distinct x), '{}'::uuid[]) into v_ids from unnest(v_reg_ids || v_name_ids) as x;
      if cardinality(v_ids) > 1 then raise exception 'import:This row matches more than one stallion. Nothing was changed.'; end if;
      select f.id, f.owner_id, f.claimed_at into v_farm_id, v_farm_owner, v_farm_claimed_at
      from public.stallion_farms f
      where f.origin = 'platform' and f.name_key = public.stallion_key(v_farm_name) and f.region = v_region;
      if not found then raise exception 'import:The farm could not be saved.'; end if;
      v_owner_name := 'Stayblz member';
      if v_farm_owner is not null then
        select left(coalesce(nullif(btrim(a.first_name || ' ' || a.last_name), ''), 'Stayblz member'), 120) into v_owner_name
        from public.accounts a where a.id = v_farm_owner;
      end if;
      if cardinality(v_ids) = 1 then
        select s.id, s.claimed into v_match, v_claimed from public.stallions s where s.id = v_ids[1];
        if v_claimed then
          v_results := v_results || jsonb_build_object('row', v_row_no, 'status', 'skipped_claimed', 'stallionId', v_match,
            'farmId', v_farm_id, 'message', 'This stallion is already claimed, so the row was left unchanged.');
          if v_reg_key is not null then v_seen := v_seen || jsonb_build_object(v_reg_key, v_row_no); end if;
          if v_name_key is not null then v_seen := v_seen || jsonb_build_object(v_name_key, v_row_no); end if;
          v_skip := true;
        end if;
      else
        v_match := null;
      end if;
      end if;
      if not v_skip then
      v_country := btrim(coalesce(v_data ->> 'country', ''));
      v_color := btrim(coalesce(v_data ->> 'color', ''));
      v_height := nullif(v_data ->> 'height_in', '')::integer;
      v_location := btrim(coalesce(v_data ->> 'location', ''));
      v_season := (v_data ->> 'season_year')::integer;
      v_fee := nullif(v_data ->> 'fee_cents', '')::bigint;
      v_currency := coalesce(nullif(v_data ->> 'fee_currency', ''), 'USD');
      v_terms := coalesce(nullif(v_data ->> 'fee_terms', ''), 'live_foal');
      v_fee_note := coalesce(v_data ->> 'fee_note', '');
      v_booking := nullif(v_data ->> 'booking_fee_cents', '')::bigint;
      v_availability := coalesce(nullif(v_data ->> 'availability', ''), 'open');
      v_methods := array(select jsonb_array_elements_text(v_data -> 'methods'));
      v_shipping := coalesce(v_data ->> 'shipping_note', '');
      v_first := nullif(v_data ->> 'first_season', '')::integer;
      v_programs := coalesce(v_data ->> 'programs', '');
      v_record := coalesce(v_data -> 'race_record', '{}'::jsonb);
      v_highlights := coalesce(array(select jsonb_array_elements_text(coalesce(v_data -> 'highlights', '[]'::jsonb))), '{}');
      v_genetics := coalesce(v_data -> 'genetics', '{}'::jsonb);
      v_fertility := nullif(v_data ->> 'fertility_rate', '')::integer;
      v_fertility_note := coalesce(v_data ->> 'fertility_note', '');
      v_description := coalesce(v_data ->> 'description', '');
      v_open := coalesce((v_data ->> 'inquiries_open')::boolean, true);
      v_source := coalesce(v_data ->> 'source', '');
      v_source_url := coalesce(v_data ->> 'source_url', '');
      if v_match is not null then
        update public.stallions set
          name = v_name, breed = v_breed, registry = v_registry, registration = v_registration, foaled_year = v_foaled,
          country = v_country, color = v_color, height_in = v_height, farm = v_farm_name, farm_id = v_farm_id,
          location = v_location, region = v_region, season_year = v_season, fee_cents = v_fee, fee_currency = v_currency,
          fee_terms = v_terms, fee_note = v_fee_note, booking_fee_cents = v_booking, availability = v_availability,
          methods = v_methods, shipping_note = v_shipping, first_season = v_first, programs = v_programs, pedigree = v_pedigree,
          race_record = v_record, highlights = v_highlights, genetics = v_genetics, fertility_rate = v_fertility,
          fertility_note = v_fertility_note, description = v_description, inquiries_open = v_open,
          source = v_source, source_url = v_source_url, source_updated_at = now(),
          status = case when status = 'hidden' then status when v_publish and status = 'draft' then 'published' else status end,
          published_at = case when status = 'hidden' then published_at when v_publish and published_at is null then now() else published_at end,
          claimed = case when v_farm_owner is not null then true else claimed end,
          owner_id = case when v_farm_owner is not null then v_farm_owner else owner_id end,
          owner_name = case when v_farm_owner is not null then v_owner_name else owner_name end,
          owner_confirmed_at = case when v_farm_owner is not null then coalesce(v_farm_claimed_at, now()) else owner_confirmed_at end,
          acquired_by_claim = case when v_farm_owner is not null then true else acquired_by_claim end,
          updated_at = now()
        where id = v_match and not claimed
        returning id, status into v_id, v_status;
        if not found then
          v_results := v_results || jsonb_build_object('row', v_row_no, 'status', 'skipped_claimed', 'stallionId', v_match,
            'farmId', v_farm_id, 'message', 'This stallion is already claimed, so the row was left unchanged.');
        else
          v_result := case when v_farm_owner is not null then 'updated_assigned' else 'updated' end;
          v_results := v_results || jsonb_build_object('row', v_row_no, 'status', v_result, 'stallionId', v_id, 'farmId', v_farm_id,
            'published', v_status = 'published', 'message', v_note);
        end if;
      else
        insert into public.stallions (owner_id, owner_name, owner_confirmed_at, claimed, posted_by, acquired_by_claim, farm_id,
          status, name, breed, registry, registration, foaled_year, country, color, height_in, farm, location, region, season_year,
          fee_cents, fee_currency, fee_terms, fee_note, booking_fee_cents, availability, methods, shipping_note, first_season, programs,
          pedigree, race_record, highlights, genetics, fertility_rate, fertility_note, description, inquiries_open,
          source, source_url, source_updated_at, published_at)
        values (
          v_farm_owner, case when v_farm_owner is null then '' else v_owner_name end,
          case when v_farm_owner is null then null else coalesce(v_farm_claimed_at, now()) end,
          v_farm_owner is not null, p_actor, v_farm_owner is not null, v_farm_id,
          case when v_publish then 'published' else 'draft' end,
          v_name, v_breed, v_registry, v_registration, v_foaled, v_country, v_color, v_height, v_farm_name, v_location, v_region, v_season,
          v_fee, v_currency, v_terms, v_fee_note, v_booking, v_availability, v_methods, v_shipping, v_first, v_programs,
          v_pedigree, v_record, v_highlights, v_genetics, v_fertility, v_fertility_note, v_description, v_open,
          v_source, v_source_url, now(), case when v_publish then now() else null end)
        returning id, status into v_id, v_status;
        v_result := case when v_farm_owner is not null then 'created_assigned' else 'created' end;
        v_results := v_results || jsonb_build_object('row', v_row_no, 'status', v_result, 'stallionId', v_id, 'farmId', v_farm_id,
          'published', v_status = 'published', 'message', v_note);
      end if;
      if v_reg_key is not null then v_seen := v_seen || jsonb_build_object(v_reg_key, v_row_no); end if;
      if v_name_key is not null then v_seen := v_seen || jsonb_build_object(v_name_key, v_row_no); end if;
      end if;
    exception when others then
      v_message := case when SQLERRM like 'import:%' then substr(SQLERRM, 8) else 'This row could not be saved.' end;
      v_results := v_results || jsonb_build_object('row', coalesce(v_row_no, 0), 'status', 'error', 'message', v_message);
    end;
  end loop;
  return jsonb_build_object('results', v_results);
end $$;

-- Featuring stays "your own stallion". An unclaimed listing has no owner, so a null owner must not count as a match.
create or replace function public.billing_purchase(p_account uuid, p_product text, p_target jsonb, p_actor uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare cat public.billing_catalog; inv_id uuid; inv public.billing_invoices; prof public.billing_profiles; acct record; listing record;
  stallion record; label text := '';
begin
  select * into cat from public.billing_catalog where id = p_product;
  if not found or cat.kind <> 'product' or cat.status <> 'active' then raise exception 'product_unavailable'; end if;
  if cat.effect = 'marketplace_feature' then
    if p_target is null or not (p_target ? 'listingId') then raise exception 'invalid_target'; end if;
    select l.id, l.name, l.seller_id into listing from public.marketplace_listings l where l.id::text = p_target ->> 'listingId';
    if not found then raise exception 'listing_not_found'; end if;
    if listing.seller_id <> p_account then raise exception 'not_your_listing'; end if;
    label := ': ' || listing.name;
  elsif cat.effect = 'stallion_feature' then
    if p_target is null or not (p_target ? 'stallionId') then raise exception 'invalid_target'; end if;
    select s.id, s.name, s.owner_id, s.status into stallion from public.stallions s where s.id::text = p_target ->> 'stallionId';
    if not found or stallion.status = 'hidden' then raise exception 'stallion_not_found'; end if;
    if stallion.owner_id is distinct from p_account then raise exception 'not_your_stallion'; end if;
    if stallion.status <> 'published' then raise exception 'stallion_not_published'; end if;
    label := ': ' || stallion.name;
  end if;
  select * into inv from public.billing_invoices
   where account_id = p_account and kind = 'purchase' and catalog_id = cat.id and status = 'open' and target = p_target
   order by created_at desc limit 1 for update;
  if found then
    return jsonb_build_object('invoice', public.billing_invoice_json(inv, true), 'reused', true);
  end if;
  select * into prof from public.billing_profiles where account_id = p_account;
  select a.email, btrim(a.first_name || ' ' || a.last_name) as name into acct from public.accounts a where a.id = p_account;
  insert into public.billing_invoices (number, issuer, kind, account_id, bill_to, catalog_id, target, status, subtotal_cents,
    total_cents, due_on, issued_at, created_by)
  values ('SBZ-' || to_char(now(), 'YYYY') || '-' || lpad(nextval('public.billing_invoice_number')::text, 6, '0'),
    'stayblz', 'purchase', p_account,
    jsonb_build_object('name', coalesce(nullif(prof.name, ''), acct.name, ''), 'email', coalesce(nullif(prof.email, ''), acct.email, '')),
    cat.id, p_target, 'open', cat.amount_cents, cat.amount_cents, now()::date, now(), p_actor)
  returning id into inv_id;
  insert into public.billing_invoice_lines (invoice_id, position, category, description, quantity, unit_cents, amount_cents)
  values (inv_id, 0, 'purchase', left(cat.name || label, 200), 1, cat.amount_cents, cat.amount_cents);
  select * into inv from public.billing_invoices where id = inv_id;
  perform public.billing_event(p_actor, p_account, null, inv_id, null, 'purchase.started', jsonb_build_object('product', cat.id));
  return jsonb_build_object('invoice', public.billing_invoice_json(inv, true), 'reused', false);
end $$;

do $$
declare f record;
begin
  for f in select p.oid::regprocedure::text as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'public' and (p.proname like 'stallion%' or p.proname in ('billing_purchase')) loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    execute format('grant execute on function %s to service_role', f.sig);
  end loop;
end $$;

notify pgrst, 'reload schema';
commit;
