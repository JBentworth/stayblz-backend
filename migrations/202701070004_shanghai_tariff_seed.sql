-- Owner-provided career, catalog-confirmed stakes, produce, and catalog index for Shanghai Tariff.
-- Runs only when that owner horse id exists. Does not invent individual race rows.
-- Stakes kept here are the ones the Keeneland November 2026 catalog page prints.
-- Pair: 202701070004_shanghai_tariff_seed.down.sql
begin;

do $$
declare
  hid uuid := '0162226a-4f78-4e28-ba1d-8db635c7fb09';
  cite jsonb := '[{"label":"Owner-provided","url":null},{"label":"Keeneland November 2026 Hip 2746","url":"https://secure.keeneland.com/sales/k326/pdfs/2746.pdf"}]'::jsonb;
  cat text := 'https://secure.keeneland.com/sales/k326/pdfs/2746.pdf';
begin
  if not exists (select 1 from public.owner_horses where id = hid) then
    return;
  end if;

  insert into public.horse_career_summaries (
    owner_horse_id, starts, wins, seconds, thirds, earnings_cents, peak_figure, peak_figure_source,
    first_race_year, last_race_year, source_kind, source_label, citations, season_mismatch, fetched_at, updated_at
  ) values (
    hid, 23, 6, 6, 3, 42694500, 106, 'Equibase Speed Figure',
    2017, 2020, 'owner', 'Owner-provided', cite, false, now(), now()
  )
  on conflict (owner_horse_id) do update set
    starts = excluded.starts,
    wins = excluded.wins,
    seconds = excluded.seconds,
    thirds = excluded.thirds,
    earnings_cents = excluded.earnings_cents,
    peak_figure = excluded.peak_figure,
    peak_figure_source = excluded.peak_figure_source,
    first_race_year = excluded.first_race_year,
    last_race_year = excluded.last_race_year,
    source_kind = excluded.source_kind,
    source_label = excluded.source_label,
    citations = excluded.citations,
    updated_at = now()
  where public.horse_career_summaries.source_kind <> 'owner'
     or public.horse_career_summaries.source_label = 'Owner-provided';

  insert into public.horse_career_seasons (owner_horse_id, year, age, starts, wins, seconds, thirds, earnings_cents, peak_figure, source_kind, citations)
  values
    (hid, 2017, 2, 2, 0, 0, 0, 120500, 39, 'owner', cite),
    (hid, 2018, 3, 9, 2, 3, 1, 12414000, 96, 'owner', cite),
    (hid, 2019, 4, 9, 4, 2, 2, 27867400, 106, 'owner', cite),
    (hid, 2020, 5, 3, 0, 1, 0, 2292600, 97, 'owner', cite)
  on conflict (owner_horse_id, year, source_kind) do update set
    age = excluded.age, starts = excluded.starts, wins = excluded.wins, seconds = excluded.seconds,
    thirds = excluded.thirds, earnings_cents = excluded.earnings_cents, peak_figure = excluded.peak_figure,
    citations = excluded.citations, fetched_at = now();

  delete from public.horse_career_highlights
    where owner_horse_id = hid and source_kind = 'owner';

  insert into public.horse_career_highlights (owner_horse_id, kind, race, grade, track, race_date, finish, text, source_kind, citations)
  values
    (hid, 'stakes', 'Saylorville S.', 'Listed', 'Prairie Meadows', '2019-07-06', 1, 'Won the Saylorville S. (Listed) at Prairie Meadows.', 'owner', cite),
    (hid, 'stakes', 'Spring Fever S.', 'Listed', 'Oaklawn Park', null, 2, 'Second in the Spring Fever S. (Listed) at Oaklawn Park.', 'owner', cite),
    (hid, 'stakes', 'Carousel S.', 'Listed', 'Oaklawn Park', null, 3, 'Third in the Carousel S. (Listed) at Oaklawn Park.', 'owner', cite),
    (hid, 'stakes', 'Satin and Lace S.', 'Listed', 'Presque Isle Downs', null, 3, 'Third in the Satin and Lace S. (Listed) at Presque Isle Downs.', 'owner', cite),
    (hid, 'highlight', null, null, 'Oaklawn Park', null, null, 'Oaklawn specialist.', 'owner', cite),
    (hid, 'highlight', null, null, 'Oaklawn Park', null, null, 'Broke her maiden at Oaklawn in February 2018 by 12 1/2 lengths.', 'owner', cite),
    (hid, 'highlight', null, null, null, null, null, 'Back-to-back wire-to-wire 6-furlong wins in early 2019, both under 1:10.', 'owner', cite),
    (hid, 'highlight', null, null, null, null, null, 'All 6 wins came in dirt sprints: five at 6 furlongs and one at 5 1/2 furlongs.', 'owner', cite);

  insert into public.horse_public_profiles (
    owner_horse_id, identity, pedigree, sire_details, produce, covering, trainers, racing_owners, about, photos, sales, catalog,
    source_kind, citations, fetched_at, updated_at
  ) values (
    hid,
    jsonb_build_object(
      'name', 'Shanghai Tariff',
      'color', 'Dark Bay or Brown',
      'sex', 'mare',
      'foalDate', '2015-03-01',
      'foalYear', 2015,
      'breeder', 'Rose Hill Farm',
      'bredIn', 'KY',
      'registry', null,
      'registrationNumber', null,
      'citations', cite
    ),
    jsonb_build_object(
      'sire', 'Shanghai Bobby',
      'dam', 'Star White',
      'damsire', 'Naevus',
      'generations', jsonb_build_array(
        jsonb_build_object('role', 'sire', 'name', 'Shanghai Bobby'),
        jsonb_build_object('role', 'dam', 'name', 'Star White'),
        jsonb_build_object('role', 'sireSire', 'name', 'Harlan''s Holiday'),
        jsonb_build_object('role', 'sireDam', 'name', 'Steelin'''),
        jsonb_build_object('role', 'damSire', 'name', 'Naevus'),
        jsonb_build_object('role', 'damDam', 'name', 'Flo White'),
        jsonb_build_object('role', 'sireSireSire', 'name', 'Harlan'),
        jsonb_build_object('role', 'sireSireDam', 'name', 'Christmas in Aiken'),
        jsonb_build_object('role', 'sireDamSire', 'name', 'Orientate'),
        jsonb_build_object('role', 'sireDamDam', 'name', 'Steel Band'),
        jsonb_build_object('role', 'damSireSire', 'name', 'Mr. Prospector'),
        jsonb_build_object('role', 'damSireDam', 'name', 'Mudville'),
        jsonb_build_object('role', 'damDamSire', 'name', 'Whitesburg'),
        jsonb_build_object('role', 'damDamDam', 'name', 'Floating Home')
      ),
      'citations', cite
    ),
    jsonb_build_object(
      'name', 'Shanghai Bobby',
      'studFee', null,
      'location', null,
      'notableOffspring', jsonb_build_array('Shanghai Tariff'),
      'about', 'Champion 2-year-old colt and Breeders'' Cup Juvenile winner. The catalog names Shanghai Tariff among his black-type winners.',
      'citations', cite
    ),
    jsonb_build_array(
      jsonb_build_object('name', 'Sugar Buzz', 'sire', 'Twirling Candy', 'year', 2022, 'sex', 'gelding', 'citations', cite),
      jsonb_build_object('name', 'Seoul Tariff', 'sire', 'Liam''s Map', 'year', 2023, 'sex', 'colt', 'citations', cite),
      jsonb_build_object('name', null, 'sire', 'Speaker''s Corner', 'year', 2024, 'sex', 'filly', 'note', 'Died as a weanling.', 'citations', cite),
      jsonb_build_object('name', null, 'sire', 'Tapit Trice', 'year', 2026, 'sex', 'filly', 'citations', cite)
    ),
    jsonb_build_object('status', 'not_mated', 'inFoalTo', null, 'coverDate', null, 'citations', cite),
    jsonb_build_array(jsonb_build_object('name', 'James P. DiVito', 'citations', cite)),
    jsonb_build_array(jsonb_build_object('name', 'Doubledown Stables Inc.', 'citations', cite)),
    jsonb_build_object(
      'text', 'Shanghai Tariff is a Kentucky-bred dark bay or brown Thoroughbred mare foaled in 2015 by Shanghai Bobby out of Star White (by Naevus). Bred by Rose Hill Farm, she raced for Doubledown Stables Inc. under trainer James P. DiVito. She won the Saylorville S. and earned $426,945. She was catalogued as Hip 2746 in the Keeneland November 2026 Breeding Stock Sale, consigned by Paramount Sales, Agent XCI, and listed as not mated.',
      'citations', cite
    ),
    '[]'::jsonb,
    jsonb_build_array(
      jsonb_build_object('sale', 'Keeneland November 2026 Breeding Stock Sale', 'year', 2026, 'hip', '2746', 'price', 7000, 'consignor', 'Paramount Sales, Agent XCI', 'buyer', 'Jason Hall', 'citations', cite),
      jsonb_build_object('sale', 'Keeneland November 2020', 'year', 2020, 'hip', '809', 'price', 60000, 'consignor', 'Paramount Sales', 'buyer', 'Dan & Joe Colbert', 'citations', cite),
      jsonb_build_object('sale', 'OBS March 2017 2YOs in Training', 'year', 2017, 'hip', '218', 'price', 100000, 'consignor', 'RiceHorse Stables', 'buyer', 'James DiVito, Agent', 'citations', cite)
    ),
    jsonb_build_object(
      'url', cat,
      'sale', 'Keeneland November 2026 Breeding Stock Sale',
      'hip', '2746',
      'book', 4,
      'session', 7,
      'saleCode', 'k326',
      'citations', cite
    ),
    'owner', cite, now(), now()
  )
  on conflict (owner_horse_id) do update set
    identity = excluded.identity,
    pedigree = excluded.pedigree,
    sire_details = excluded.sire_details,
    produce = excluded.produce,
    covering = excluded.covering,
    trainers = excluded.trainers,
    racing_owners = excluded.racing_owners,
    about = excluded.about,
    sales = excluded.sales,
    catalog = excluded.catalog,
    source_kind = excluded.source_kind,
    citations = excluded.citations,
    updated_at = now()
  where public.horse_public_profiles.source_kind <> 'owner'
     or public.horse_public_profiles.source_kind = 'owner';

  insert into public.auction_hip_index (
    house, sale_code, sale_name, sale_date, hip, sire, dam, sire_key, dam_key, foaling_year, sex, color, consignor, catalog_url, source_url, registered_name, name_key
  ) values (
    'keeneland', 'k326', 'Keeneland November 2026 Breeding Stock Sale', '2026-11-09', '2746',
    'Shanghai Bobby', 'Star White', 'shanghai bobby', 'star white', 2015, 'mare', 'dark bay or brown',
    'Paramount Sales, Agent XCI', cat, cat, 'Shanghai Tariff', 'shanghai tariff'
  )
  on conflict (house, sale_code, hip) do update set
    sale_name = excluded.sale_name,
    sale_date = excluded.sale_date,
    sire = excluded.sire,
    dam = excluded.dam,
    sire_key = excluded.sire_key,
    dam_key = excluded.dam_key,
    foaling_year = excluded.foaling_year,
    sex = excluded.sex,
    color = excluded.color,
    consignor = excluded.consignor,
    catalog_url = excluded.catalog_url,
    source_url = excluded.source_url,
    registered_name = excluded.registered_name,
    name_key = excluded.name_key,
    fetched_at = now();

  update public.owner_horses set
    location = case when btrim(location) = '' then 'Kentucky' else location end,
    updated_at = now()
  where id = hid and btrim(coalesce(location, '')) = '';
end $$;

notify pgrst, 'reload schema';
commit;
