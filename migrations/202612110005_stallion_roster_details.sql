-- Extra public facts for unclaimed stallion listings: speed figure, sources, progeny counts,
-- external video links, a brochure, a genetics note, and the farm's social pages.
-- Pedigree itself stays in the existing jsonb (4 generations, 30 names). Additive only.
-- Apply after 202612110004_stallion_photos.sql. Safe to run again.
-- A blank import cell does not clear these fields. A photo already rehosted on stallion-photos
-- is not replaced by a later farm or Wikimedia link.
begin;

alter table public.stallions add column if not exists speed_figure text not null default '';
alter table public.stallions drop constraint if exists stallions_speed_figure_check;
alter table public.stallions add constraint stallions_speed_figure_check
  check (length(speed_figure) <= 80 and speed_figure !~ '[<>]');

alter table public.stallions add column if not exists race_record_source_url text not null default '';
alter table public.stallions add column if not exists pedigree_source_url text not null default '';
alter table public.stallions add column if not exists brochure_url text not null default '';
alter table public.stallions drop constraint if exists stallions_roster_urls_check;
alter table public.stallions add constraint stallions_roster_urls_check
  check (
    length(race_record_source_url) <= 1000 and (race_record_source_url = '' or race_record_source_url ~ '^https://') and race_record_source_url !~ '[<>]'
    and length(pedigree_source_url) <= 1000 and (pedigree_source_url = '' or pedigree_source_url ~ '^https://') and pedigree_source_url !~ '[<>]'
    and length(brochure_url) <= 1000 and (brochure_url = '' or brochure_url ~ '^https://') and brochure_url !~ '[<>]'
  );

alter table public.stallions add column if not exists record_as_of date;
alter table public.stallions drop constraint if exists stallions_record_as_of_check;
alter table public.stallions add constraint stallions_record_as_of_check
  check (record_as_of is null or record_as_of between date '1900-01-01' and date '2100-01-01');

alter table public.stallions add column if not exists progeny_stakes_winners integer;
alter table public.stallions add column if not exists progeny_graded_winners integer;
alter table public.stallions add column if not exists progeny_g1_winners integer;
alter table public.stallions add column if not exists progeny_earnings_cents bigint;
alter table public.stallions drop constraint if exists stallions_progeny_counts_check;
alter table public.stallions add constraint stallions_progeny_counts_check
  check (
    (progeny_stakes_winners is null or progeny_stakes_winners between 0 and 100000)
    and (progeny_graded_winners is null or progeny_graded_winners between 0 and 100000)
    and (progeny_g1_winners is null or progeny_g1_winners between 0 and 100000)
    and (progeny_earnings_cents is null or progeny_earnings_cents between 0 and 100000000000000)
  );

alter table public.stallions add column if not exists progeny_note text not null default '';
alter table public.stallions add column if not exists genetics_note text not null default '';
alter table public.stallions drop constraint if exists stallions_roster_notes_check;
alter table public.stallions add constraint stallions_roster_notes_check
  check (length(progeny_note) <= 300 and length(genetics_note) <= 300 and progeny_note !~ '[<>]' and genetics_note !~ '[<>]');

create or replace function public.stallion_https_list(urls text[]) returns boolean
language sql immutable set search_path = pg_catalog as $$
  select cardinality(urls) <= 8
    and not exists (
      select 1 from unnest(urls) as u(url)
      where length(url) > 1000 or url !~ '^https://' or url ~ '[<>]'
    )
$$;
revoke all on function public.stallion_https_list(text[]) from public, anon, authenticated;

alter table public.stallions add column if not exists video_urls text[] not null default '{}';
alter table public.stallions drop constraint if exists stallions_video_urls_check;
alter table public.stallions add constraint stallions_video_urls_check
  check (public.stallion_https_list(video_urls));

alter table public.stallion_farms add column if not exists facebook text not null default '';
alter table public.stallion_farms add column if not exists instagram text not null default '';
alter table public.stallion_farms add column if not exists x_url text not null default '';
alter table public.stallion_farms add column if not exists youtube text not null default '';
alter table public.stallion_farms drop constraint if exists stallion_farms_social_check;
alter table public.stallion_farms add constraint stallion_farms_social_check
  check (
    length(facebook) <= 300 and (facebook = '' or facebook ~ '^https://') and facebook !~ '[<>]'
    and length(instagram) <= 300 and (instagram = '' or instagram ~ '^https://') and instagram !~ '[<>]'
    and length(x_url) <= 300 and (x_url = '' or x_url ~ '^https://') and x_url !~ '[<>]'
    and length(youtube) <= 300 and (youtube = '' or youtube ~ '^https://') and youtube !~ '[<>]'
  );

create or replace function public.stallion_farm_contact(p_farm uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(
    (select jsonb_build_object(
        'id', f.id, 'name', f.name, 'phone', f.phone, 'email', f.email, 'website', f.website,
        'facebook', f.facebook, 'instagram', f.instagram, 'x', f.x_url, 'youtube', f.youtube,
        'location', f.location, 'region', f.region, 'claimed', f.owner_id is not null)
     from public.stallion_farms f where f.id = p_farm),
    jsonb_build_object('id', null, 'name', '', 'phone', '', 'email', '', 'website', '',
      'facebook', '', 'instagram', '', 'x', '', 'youtube', '', 'location', '', 'region', '', 'claimed', false))
$$;

-- A rehosted cover stays. Credit, licence and page stay with it. A blank link still changes nothing.
create or replace function public.stallion_apply_import_photos(p_rows jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v jsonb; s public.stallions; v_url text; v_out jsonb := '[]'::jsonb; v_result text;
begin
  if jsonb_typeof(p_rows) <> 'array' then raise exception 'bad_import'; end if;
  for v in select jsonb_array_elements(p_rows)
  loop
    v_url := btrim(coalesce(v ->> 'url', ''));
    if v_url = '' then
      v_result := 'blank';
    else
      select * into s from public.stallions where id = (v ->> 'stallionId')::uuid for update;
      if not found then
        v_result := 'missing';
      elsif position('/storage/v1/object/public/stallion-photos/' in s.photo_url) > 0 then
        v_result := 'kept';
      elsif s.owner_id is not null and exists (
        select 1 from public.stallion_files f
        where f.stallion_id = s.id and f.kind = 'photo' and f.owner_id = s.owner_id
      ) then
        v_result := 'owner_photo';
      elsif s.claimed and not coalesce((v ->> 'allow')::boolean, false) then
        v_result := 'claimed';
      else
        update public.stallions set
          photo_url = left(v_url, 1000),
          photo_credit = left(btrim(coalesce(v ->> 'credit', '')), 200),
          photo_license_url = left(btrim(coalesce(v ->> 'licenseUrl', '')), 1000),
          photo_page_url = left(btrim(coalesce(v ->> 'pageUrl', '')), 1000),
          photo_source = case when btrim(coalesce(v ->> 'source', '')) in ('wikimedia', 'farm') then btrim(v ->> 'source') else '' end,
          updated_at = now()
        where id = s.id;
        v_result := 'set';
      end if;
    end if;
    v_out := v_out || jsonb_build_object('row', coalesce((v ->> 'row')::int, 0), 'result', v_result);
  end loop;
  return v_out;
end $$;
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
    'geneticsNote', s.genetics_note, 'speedFigure', s.speed_figure,
    'raceRecordSourceUrl', s.race_record_source_url, 'pedigreeSourceUrl', s.pedigree_source_url, 'recordAsOf', s.record_as_of,
    'progenyStakesWinners', s.progeny_stakes_winners, 'progenyGradedWinners', s.progeny_graded_winners,
    'progenyG1Winners', s.progeny_g1_winners, 'progenyEarnings', s.progeny_earnings_cents, 'progenyNote', s.progeny_note,
    'videoUrls', to_jsonb(s.video_urls), 'brochureUrl', s.brochure_url,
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
  v_speed text; v_race_src text; v_ped_src text; v_as_of date; v_prog_stakes integer; v_prog_graded integer;
  v_prog_g1 integer; v_prog_earn bigint; v_prog_note text; v_gene_note text; v_videos text[]; v_brochure text;
  v_reg_key text; v_name_key text; v_dup integer; v_reg_ids uuid[]; v_name_ids uuid[]; v_ids uuid[];
  v_match uuid; v_claimed boolean; v_farm_id uuid; v_farm_owner uuid; v_farm_claimed_at timestamptz; v_owner_name text;
  v_id uuid; v_status text; v_result text; v_message text; v_skip boolean;
begin
  if p_actor is null or jsonb_typeof(p_rows) <> 'array' then raise exception 'bad_import'; end if;
  perform pg_advisory_xact_lock(81420011);
  insert into public.stallion_farms as f (name, name_key, phone, email, website, facebook, instagram, x_url, youtube, location, region, origin, created_by)
  select distinct on (public.stallion_key(btrim(r.data ->> 'farm_name')), btrim(r.data ->> 'region'))
    btrim(r.data ->> 'farm_name'), public.stallion_key(btrim(r.data ->> 'farm_name')),
    left(btrim(coalesce(r.data ->> 'farm_phone', '')), 40), left(btrim(coalesce(r.data ->> 'farm_email', '')), 120),
    left(btrim(coalesce(r.data ->> 'farm_website', '')), 300),
    left(btrim(coalesce(r.data ->> 'farm_facebook', '')), 300), left(btrim(coalesce(r.data ->> 'farm_instagram', '')), 300),
    left(btrim(coalesce(r.data ->> 'farm_x', '')), 300), left(btrim(coalesce(r.data ->> 'farm_youtube', '')), 300),
    left(btrim(coalesce(r.data ->> 'location', '')), 80),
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
    facebook = case when f.owner_id is null and excluded.facebook <> '' then excluded.facebook else f.facebook end,
    instagram = case when f.owner_id is null and excluded.instagram <> '' then excluded.instagram else f.instagram end,
    x_url = case when f.owner_id is null and excluded.x_url <> '' then excluded.x_url else f.x_url end,
    youtube = case when f.owner_id is null and excluded.youtube <> '' then excluded.youtube else f.youtube end,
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
      v_speed := left(btrim(coalesce(v_data ->> 'speed_figure', '')), 80);
      v_race_src := left(btrim(coalesce(v_data ->> 'race_record_source_url', '')), 1000);
      v_ped_src := left(btrim(coalesce(v_data ->> 'pedigree_source_url', '')), 1000);
      v_as_of := nullif(v_data ->> 'record_as_of', '')::date;
      v_prog_stakes := nullif(v_data ->> 'progeny_stakes_winners', '')::integer;
      v_prog_graded := nullif(v_data ->> 'progeny_graded_winners', '')::integer;
      v_prog_g1 := nullif(v_data ->> 'progeny_g1_winners', '')::integer;
      v_prog_earn := nullif(v_data ->> 'progeny_earnings_cents', '')::bigint;
      v_prog_note := left(btrim(coalesce(v_data ->> 'progeny_note', '')), 300);
      v_gene_note := left(btrim(coalesce(v_data ->> 'genetics_note', '')), 300);
      v_brochure := left(btrim(coalesce(v_data ->> 'brochure_url', '')), 1000);
      v_videos := coalesce(array(select jsonb_array_elements_text(coalesce(v_data -> 'video_urls', '[]'::jsonb))), '{}');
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
          speed_figure = case when v_speed <> '' then v_speed else speed_figure end,
          race_record_source_url = case when v_race_src <> '' then v_race_src else race_record_source_url end,
          pedigree_source_url = case when v_ped_src <> '' then v_ped_src else pedigree_source_url end,
          record_as_of = coalesce(v_as_of, record_as_of),
          progeny_stakes_winners = coalesce(v_prog_stakes, progeny_stakes_winners),
          progeny_graded_winners = coalesce(v_prog_graded, progeny_graded_winners),
          progeny_g1_winners = coalesce(v_prog_g1, progeny_g1_winners),
          progeny_earnings_cents = coalesce(v_prog_earn, progeny_earnings_cents),
          progeny_note = case when v_prog_note <> '' then v_prog_note else progeny_note end,
          genetics_note = case when v_gene_note <> '' then v_gene_note else genetics_note end,
          brochure_url = case when v_brochure <> '' then v_brochure else brochure_url end,
          video_urls = case when cardinality(v_videos) > 0 then v_videos else video_urls end,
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
          source, source_url, source_updated_at, published_at,
          speed_figure, race_record_source_url, pedigree_source_url, record_as_of,
          progeny_stakes_winners, progeny_graded_winners, progeny_g1_winners, progeny_earnings_cents, progeny_note,
          genetics_note, brochure_url, video_urls)
        values (
          v_farm_owner, case when v_farm_owner is null then '' else v_owner_name end,
          case when v_farm_owner is null then null else coalesce(v_farm_claimed_at, now()) end,
          v_farm_owner is not null, p_actor, v_farm_owner is not null, v_farm_id,
          case when v_publish then 'published' else 'draft' end,
          v_name, v_breed, v_registry, v_registration, v_foaled, v_country, v_color, v_height, v_farm_name, v_location, v_region, v_season,
          v_fee, v_currency, v_terms, v_fee_note, v_booking, v_availability, v_methods, v_shipping, v_first, v_programs,
          v_pedigree, v_record, v_highlights, v_genetics, v_fertility, v_fertility_note, v_description, v_open,
          v_source, v_source_url, now(), case when v_publish then now() else null end,
          v_speed, v_race_src, v_ped_src, v_as_of,
          v_prog_stakes, v_prog_graded, v_prog_g1, v_prog_earn, v_prog_note,
          v_gene_note, v_brochure, v_videos)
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

do $$
declare f record;
begin
  for f in select p.oid::regprocedure::text as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'public' and p.proname in ('stallion_farm_contact', 'stallion_profile', 'stallion_import_batch', 'stallion_apply_import_photos') loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    execute format('grant execute on function %s to service_role', f.sig);
  end loop;
end $$;

notify pgrst, 'reload schema';
commit;
