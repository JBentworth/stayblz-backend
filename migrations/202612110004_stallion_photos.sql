-- Optional external cover photo on a stallion (an https image we do not re-host), with credit and licence.
-- An uploaded photo file still wins on the page when the stallion's owner added it. Apply after
-- 202612110003_unclaimed_stallions.sql. Safe to run again. Does not change existing listing rows
-- beyond filling the new columns with blanks.
begin;

alter table public.stallions add column if not exists photo_url text not null default '';
alter table public.stallions add column if not exists photo_credit text not null default '';
alter table public.stallions add column if not exists photo_license_url text not null default '';
alter table public.stallions add column if not exists photo_page_url text not null default '';
alter table public.stallions add column if not exists photo_source text not null default '';

alter table public.stallions drop constraint if exists stallions_photo_url_check;
alter table public.stallions add constraint stallions_photo_url_check
  check (length(photo_url) <= 1000 and (photo_url = '' or photo_url ~ '^https://') and photo_url !~ '[<>]');
alter table public.stallions drop constraint if exists stallions_photo_credit_check;
alter table public.stallions add constraint stallions_photo_credit_check
  check (length(photo_credit) <= 200 and photo_credit !~ '[<>]');
alter table public.stallions drop constraint if exists stallions_photo_license_url_check;
alter table public.stallions add constraint stallions_photo_license_url_check
  check (length(photo_license_url) <= 1000 and (photo_license_url = '' or photo_license_url ~ '^https://') and photo_license_url !~ '[<>]');
alter table public.stallions drop constraint if exists stallions_photo_page_url_check;
alter table public.stallions add constraint stallions_photo_page_url_check
  check (length(photo_page_url) <= 1000 and (photo_page_url = '' or photo_page_url ~ '^https://') and photo_page_url !~ '[<>]');
alter table public.stallions drop constraint if exists stallions_photo_source_check;
alter table public.stallions add constraint stallions_photo_source_check
  check (photo_source in ('', 'wikimedia', 'farm'));

-- Null when there is no external image, or when the owner has uploaded their own photo (that file stays the cover).
create or replace function public.stallion_external_photo(s public.stallions) returns jsonb
language sql stable security definer set search_path = '' as $$
  select case
    when btrim(coalesce(s.photo_url, '')) = '' then null
    when s.owner_id is not null and exists (
      select 1 from public.stallion_files f
      where f.stallion_id = s.id and f.kind = 'photo' and f.owner_id = s.owner_id
    ) then null
    else jsonb_build_object(
      'url', s.photo_url,
      'credit', nullif(btrim(s.photo_credit), ''),
      'licenseUrl', nullif(btrim(s.photo_license_url), ''),
      'pageUrl', nullif(btrim(s.photo_page_url), ''),
      'source', nullif(btrim(s.photo_source), ''))
  end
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
    'photo', public.stallion_external_photo(s),
    'cover', (select jsonb_build_object('id', f.id, 'kind', f.kind, 'poster', f.poster_key is not null)
              from public.stallion_files f where f.stallion_id = s.id and f.kind in ('photo', 'video')
              order by f.position, f.created_at limit 1),
    'photoCount', (select count(*) from public.stallion_files f where f.stallion_id = s.id and f.kind = 'photo'),
    'videoCount', (select count(*) from public.stallion_files f where f.stallion_id = s.id and f.kind = 'video'),
    'publishedAt', s.published_at, 'updatedAt', s.updated_at)
$$;

-- One batch of photo links from an import. A blank url changes nothing. A photo file the stallion's
-- owner uploaded is never replaced. p_rows: [{row, stallionId, url, credit, licenseUrl, pageUrl, source, allow}].
-- allow is true only for a horse this import just created or updated while it was unclaimed.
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

do $$
declare f record;
begin
  for f in select p.oid::regprocedure::text as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'public' and p.proname in ('stallion_external_photo', 'stallion_card', 'stallion_apply_import_photos') loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    execute format('grant execute on function %s to service_role', f.sig);
  end loop;
end $$;

notify pgrst, 'reload schema';
commit;
