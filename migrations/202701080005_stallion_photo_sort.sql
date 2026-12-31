-- Default stallion directory order: stallions with a photo come first.
-- An explicit sort (name, fee, and the rest) is unchanged. Safe to run again.
-- Apply after 202612290018_stallion_discipline.sql. Deploy does not apply this file.
-- Rollback: migrations/202701080005_stallion_photo_sort.down.sql
begin;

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
      case when v_sort = 'runners' or v_in_data then public.stallion_runner_count(s.name) else 0 end as runners_n,
      (
        btrim(coalesce(s.photo_url, '')) <> ''
        or exists (
          select 1 from public.stallion_files f
          where f.stallion_id = s.id
            and (f.kind = 'photo' or (f.kind = 'video' and f.poster_key is not null))
        )
      ) as has_photo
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
        -- Default "Most saved" keeps photographed stallions ahead of the rest, then the old popular order.
        case when v_sort = 'popular' and k.has_photo then 0 when v_sort = 'popular' then 1 else 0 end,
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

revoke all on function public.stallions_search(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.stallions_search(uuid, jsonb) to service_role;

notify pgrst, 'reload schema';
commit;
