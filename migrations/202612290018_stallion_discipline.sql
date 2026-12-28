-- Quarter Horse discipline: racing, barrel, or performance. Additive and safe to run again.
-- Apply after 202612110005_stallion_roster_details.sql. Deploy does not apply this file.
-- Rollback: migrations/202612290018_stallion_discipline.down.sql
begin;

alter table public.stallions add column if not exists discipline text not null default '';
alter table public.stallions drop constraint if exists stallions_discipline_check;
alter table public.stallions add constraint stallions_discipline_check
  check (discipline in ('', 'racing', 'barrel', 'performance', 'other'));

create index if not exists stallions_discipline_idx
  on public.stallions (breed, discipline)
  where status = 'published';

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
    'discipline', s.discipline,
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
    'photo', public.stallion_external_photo(s),
    'cover', (select jsonb_build_object('id', f.id, 'kind', f.kind, 'poster', f.poster_key is not null)
              from public.stallion_files f where f.stallion_id = s.id and f.kind in ('photo', 'video')
              order by f.position, f.created_at limit 1),
    'photoCount', (select count(*) from public.stallion_files f where f.stallion_id = s.id and f.kind = 'photo'),
    'videoCount', (select count(*) from public.stallion_files f where f.stallion_id = s.id and f.kind = 'video'),
    'publishedAt', s.published_at, 'updatedAt', s.updated_at)
$$;

create or replace function public.stallions_search(p_viewer uuid, p_q jsonb) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_q text := nullif(replace(replace(replace(left(btrim(coalesce(p_q ->> 'q', '')), 60), '\', '\\'), '%', '\%'), '_', '\_'), '');
  v_breed text := nullif(p_q ->> 'breed', '');
  v_discipline text := nullif(p_q ->> 'discipline', '');
  v_region text := nullif(p_q ->> 'region', '');
  v_fee_min bigint := nullif(p_q ->> 'feeMin', '')::bigint;
  v_fee_max bigint := nullif(p_q ->> 'feeMax', '')::bigint;
  v_private boolean := coalesce((p_q ->> 'privateFee')::boolean, false);
  v_avail text := nullif(p_q ->> 'availability', '');
  v_method text := nullif(p_q ->> 'method', '');
  v_sire text := public.stallion_key(p_q ->> 'sire');
  v_ancestor text := public.stallion_key(p_q ->> 'ancestor');
  v_saved boolean := coalesce((p_q ->> 'saved')::boolean, false) and p_viewer is not null;
  v_video boolean := coalesce((p_q ->> 'video')::boolean, false);
  v_in_data boolean := coalesce((p_q ->> 'inData')::boolean, false);
  v_sort text := coalesce(nullif(p_q ->> 'sort', ''), 'popular');
  v_page integer := greatest(0, least(coalesce(nullif(p_q ->> 'page', '')::integer, 0), 200));
  v_size constant integer := 24;
  v_total integer;
  v_rows jsonb;
begin
  if v_discipline is not null and v_discipline not in ('racing', 'barrel', 'performance', 'other') then
    v_discipline := null;
  end if;
  with base as (
    select s.*,
      (select count(*) from public.stallion_saves v where v.stallion_id = s.id) as saves_n,
      coalesce((select sum(w.views) from public.stallion_views w where w.stallion_id = s.id and w.day > current_date - 30), 0) as views_n,
      coalesce(s.featured_until > now(), false) as featured_now,
      case when v_sort = 'runners' or v_in_data then public.stallion_runner_count(s.name) else 0 end as runners_n
    from public.stallions s
    where s.status = 'published'
      and (v_breed is null or s.breed = v_breed)
      -- Racing is the default Quarter Horse view. A blank discipline stays in that view until it is set,
      -- so the directory does not go empty between deploy and the classification load.
      and (v_discipline is null
           or s.discipline = v_discipline
           or (v_discipline = 'racing' and s.discipline = ''))
      and (v_region is null or s.region = v_region or s.region like v_region || '-%')
      and (v_avail is null or (v_avail = 'open' and s.availability in ('open', 'limited')) or s.availability = v_avail)
      and (v_method is null or v_method = any (s.methods))
      and (v_fee_min is null or (s.fee_currency = 'USD' and s.fee_cents >= v_fee_min) or (v_private and s.fee_cents is null))
      and (v_fee_max is null or (s.fee_currency = 'USD' and s.fee_cents <= v_fee_max) or (v_private and s.fee_cents is null))
      and (not v_private or v_fee_min is not null or v_fee_max is not null or s.fee_cents is null)
      and (v_sire = '' or public.stallion_key(s.pedigree ->> 's') = v_sire)
      and (v_ancestor = '' or exists (select 1 from jsonb_each_text(s.pedigree) e where public.stallion_key(e.value) = v_ancestor))
      and (not v_saved or exists (select 1 from public.stallion_saves v where v.stallion_id = s.id and v.account_id = p_viewer))
      and (not v_video or exists (select 1 from public.stallion_files f where f.stallion_id = s.id and f.kind = 'video'))
      and (v_q is null or s.name ilike '%' || v_q || '%' or s.farm ilike '%' || v_q || '%' or s.location ilike '%' || v_q || '%'
           or coalesce(s.pedigree ->> 's', '') ilike '%' || v_q || '%')
  ), kept as (
    select * from base where not v_in_data or runners_n > 0
  ), ordered as (
    select k.*, count(*) over () as total_n,
      row_number() over (order by
        case when v_sort = 'popular' and k.featured_now then 0 else 1 end,
        case when v_sort = 'popular' then k.saves_n * 5 + k.views_n end desc nulls last,
        case when v_sort in ('fee-asc', 'fee-desc') then case when k.fee_cents is null then 2 when k.fee_currency = 'USD' then 0 else 1 end end asc nulls last,
        case when v_sort in ('fee-asc', 'fee-desc') then k.fee_currency end asc nulls last,
        case when v_sort = 'fee-asc' then coalesce(k.fee_cents, 9223372036854775807) end asc nulls last,
        case when v_sort = 'fee-desc' then coalesce(k.fee_cents, -1) end desc nulls last,
        case when v_sort = 'name' then lower(k.name) end asc nulls last,
        case when v_sort = 'runners' then k.runners_n end desc nulls last,
        case when v_sort = 'young' then coalesce(k.first_season, k.foaled_year + 4) end desc nulls last,
        k.published_at desc nulls last, k.id) as rn
    from kept k
  )
  select coalesce(max(o.total_n), 0)::integer,
    coalesce(jsonb_agg(public.stallion_card(st, p_viewer) || jsonb_build_object('runners',
        case when v_sort = 'runners' or v_in_data then o.runners_n else public.stallion_runner_count(o.name) end) order by o.rn)
      filter (where o.rn > v_page * v_size and o.rn <= (v_page + 1) * v_size), '[]'::jsonb)
    into v_total, v_rows
  from ordered o join public.stallions st on st.id = o.id;
  return jsonb_build_object('stallions', v_rows, 'total', v_total, 'page', v_page, 'more', v_total > (v_page + 1) * v_size);
end $$;

-- Sets only discipline. Claimed rows may be updated this way; no other column changes.
create or replace function public.stallion_apply_import_discipline(p_rows jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v jsonb; v_id uuid; v_discipline text; v_out jsonb := '[]'::jsonb; v_result text;
begin
  if jsonb_typeof(p_rows) <> 'array' then raise exception 'bad_import'; end if;
  for v in select jsonb_array_elements(p_rows)
  loop
    v_result := 'blank';
    begin
      v_id := nullif(v ->> 'stallionId', '')::uuid;
      v_discipline := btrim(coalesce(v ->> 'discipline', ''));
      if v_id is null or v_discipline = '' then
        v_result := 'blank';
      elsif v_discipline not in ('racing', 'barrel', 'performance', 'other') then
        v_result := 'error';
      else
        update public.stallions set discipline = v_discipline, updated_at = now()
         where id = v_id and discipline is distinct from v_discipline;
        if found then v_result := 'set';
        elsif exists (select 1 from public.stallions s where s.id = v_id) then v_result := 'unchanged';
        else v_result := 'missing';
        end if;
      end if;
    exception when others then
      v_result := 'error';
    end;
    v_out := v_out || jsonb_build_object('row', coalesce((v ->> 'row')::int, 0), 'result', v_result);
  end loop;
  return v_out;
end $$;

revoke all on function public.stallion_card(public.stallions, uuid) from public, anon, authenticated;
revoke all on function public.stallions_search(uuid, jsonb) from public, anon, authenticated;
revoke all on function public.stallion_apply_import_discipline(jsonb) from public, anon, authenticated;
grant execute on function public.stallion_card(public.stallions, uuid) to service_role;
grant execute on function public.stallions_search(uuid, jsonb) to service_role;
grant execute on function public.stallion_apply_import_discipline(jsonb) to service_role;

notify pgrst, 'reload schema';
commit;
