-- NOT applied to production. Apply after 202612280002_claim_game.sql. Safe to re-run.
--
-- Claim Game value reports. One row per imported report, one row per horse in a race.
-- Importing the same file again updates those rows. It does not insert a second copy.
-- Nothing here charges a card. Historical races can be stored and are not a claim.

begin;

create table if not exists public.claim_game_value_reports (
  id uuid primary key default gen_random_uuid(),
  source_key text not null unique check (source_key ~ '^[a-f0-9]{64}$'),
  title text not null check (char_length(btrim(title)) between 1 and 300),
  generated_label text check (generated_label is null or char_length(generated_label) <= 80),
  window_start date,
  window_end date,
  tiers jsonb not null default '[]'::jsonb check (jsonb_typeof(tiers) = 'array'),
  counts jsonb not null default '{}'::jsonb check (jsonb_typeof(counts) = 'object'),
  meta jsonb not null default '{}'::jsonb check (jsonb_typeof(meta) = 'object'),
  standouts jsonb not null default '{}'::jsonb check (jsonb_typeof(standouts) = 'object'),
  summary text check (summary is null or char_length(summary) <= 4000),
  entry_count integer not null default 0 check (entry_count >= 0 and entry_count <= 1000000),
  imported_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.claim_game_value_entries (
  id uuid primary key default gen_random_uuid(),
  report_id uuid not null references public.claim_game_value_reports(id) on delete cascade,
  entry_key text not null unique check (char_length(entry_key) between 3 and 200),
  horse_name text not null check (char_length(btrim(horse_name)) between 1 and 200),
  tier text not null check (tier in ('$50k+', '$25k-$49k', '$10k-$24k', 'Under $10k')),
  standout boolean not null default false,
  standout_rank integer check (standout_rank is null or standout_rank between 1 and 100),
  sort_index integer not null check (sort_index >= 0 and sort_index <= 1000000),
  breeding_future_category text check (
    breeding_future_category is null
    or breeding_future_category in ('breeding_future', 'ridgling', 'unverified', 'gelding')
  ),
  sex text check (sex is null or char_length(sex) <= 40),
  sex_line text check (sex_line is null or char_length(sex_line) <= 300),
  is_gelding boolean,
  age integer check (age is null or age between 1 and 30),
  track_name text check (track_name is null or char_length(track_name) <= 120),
  track_slug text check (track_slug is null or char_length(track_slug) <= 120),
  race_date date not null,
  race_number integer check (race_number is null or race_number between 1 and 99),
  program text check (program is null or char_length(program) <= 20),
  post_time text check (post_time is null or char_length(post_time) <= 80),
  post_time_local text check (post_time_local is null or char_length(post_time_local) <= 80),
  distance_surface text check (distance_surface is null or char_length(distance_surface) <= 160),
  race_conditions text check (race_conditions is null or char_length(race_conditions) <= 500),
  restrictions text check (restrictions is null or char_length(restrictions) <= 300),
  claiming_price integer not null check (claiming_price > 0 and claiming_price <= 2000000000),
  purse_text text check (purse_text is null or char_length(purse_text) <= 40),
  purse_amount integer check (purse_amount is null or (purse_amount >= 0 and purse_amount <= 2000000000)),
  is_optional_claiming boolean not null default false,
  trainer text check (trainer is null or char_length(trainer) <= 160),
  jockey text check (jockey is null or char_length(jockey) <= 160),
  sire text check (sire is null or char_length(sire) <= 120),
  dam text check (dam is null or char_length(dam) <= 120),
  dam_sire text check (dam_sire is null or char_length(dam_sire) <= 120),
  pedigree_line text check (pedigree_line is null or char_length(pedigree_line) <= 400),
  pedigree_status text check (pedigree_status is null or char_length(pedigree_status) <= 300),
  pedigree_source text check (pedigree_source is null or char_length(pedigree_source) <= 500),
  own_black_type_confirmed boolean,
  own_black_type_text text check (own_black_type_text is null or char_length(own_black_type_text) <= 4000),
  own_black_type_source text check (own_black_type_source is null or char_length(own_black_type_source) <= 500),
  first_dam jsonb not null default '{}'::jsonb check (jsonb_typeof(first_dam) = 'object'),
  record_text text check (record_text is null or char_length(record_text) <= 200),
  earnings_usd integer check (earnings_usd is null or (earnings_usd >= 0 and earnings_usd <= 2000000000)),
  earnings_to_tag numeric check (earnings_to_tag is null or earnings_to_tag >= 0),
  sales_history jsonb not null default '{}'::jsonb check (jsonb_typeof(sales_history) = 'object'),
  sale_to_tag numeric check (sale_to_tag is null or sale_to_tag >= 0),
  why_value text check (why_value is null or char_length(why_value) <= 2000),
  value_score integer check (value_score is null or value_score between 0 and 1000000),
  risk_flags jsonb not null default '[]'::jsonb check (jsonb_typeof(risk_flags) = 'array'),
  also_eligible boolean not null default false,
  scratched boolean not null default false,
  scratch_note text check (scratch_note is null or char_length(scratch_note) <= 200),
  is_mto boolean not null default false,
  re_entered boolean not null default false,
  re_entered_note text check (re_entered_note is null or char_length(re_entered_note) <= 500),
  layoff jsonb not null default '{}'::jsonb check (jsonb_typeof(layoff) = 'object'),
  vets_list jsonb not null default '{}'::jsonb check (jsonb_typeof(vets_list) = 'object'),
  not_checked jsonb not null default '[]'::jsonb check (jsonb_typeof(not_checked) = 'array'),
  not_checked_notes jsonb not null default '[]'::jsonb check (jsonb_typeof(not_checked_notes) = 'array'),
  sources jsonb not null default '{}'::jsonb check (jsonb_typeof(sources) = 'object'),
  stayblz_profile_url text check (stayblz_profile_url is null or stayblz_profile_url ~ '^https://'),
  stayblz jsonb not null default '{}'::jsonb check (jsonb_typeof(stayblz) = 'object'),
  equibase_status text check (equibase_status is null or char_length(equibase_status) <= 80),
  hrn_url text check (hrn_url is null or hrn_url ~ '^https://'),
  entries_source text check (entries_source is null or entries_source ~ '^https://'),
  formfav_code text check (formfav_code is null or formfav_code in ('gallops', 'harness')),
  raw jsonb not null default '{}'::jsonb check (jsonb_typeof(raw) = 'object'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists claim_game_value_entries_date
  on public.claim_game_value_entries (race_date, track_name);
create index if not exists claim_game_value_entries_report
  on public.claim_game_value_entries (report_id, sort_index);

create table if not exists public.claim_game_value_actions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  entry_id uuid not null references public.claim_game_value_entries(id) on delete cascade,
  review_status text not null default 'new' check (review_status in ('new', 'shortlisted', 'watching', 'claimed', 'dismissed')),
  manager_notes text check (manager_notes is null or char_length(manager_notes) <= 4000),
  updated_at timestamptz not null default now(),
  unique (user_id, entry_id)
);

create index if not exists claim_game_value_actions_entry
  on public.claim_game_value_actions (entry_id);

-- One round trip for a full report. The same source_key updates the report.
-- The same entry_key updates that horse. Rows this file no longer includes are removed
-- from this report only. A member's status on a horse that remains is kept.
create or replace function public.claim_game_import_value_report(p_report text, p_actor uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $fn$
declare
  doc jsonb := p_report::jsonb;
  entries jsonb := doc->'entries';
  rid uuid;
  already integer := 0;
  removed integer := 0;
  saved integer := 0;
begin
  if doc is null or jsonb_typeof(doc) <> 'object' or entries is null or jsonb_typeof(entries) <> 'array' then
    raise exception 'value_report_invalid';
  end if;
  if doc->>'source_key' is null or doc->>'title' is null then
    raise exception 'value_report_invalid';
  end if;

  insert into public.claim_game_value_reports (
    source_key, title, generated_label, window_start, window_end, tiers, counts, meta, standouts, summary, imported_by, updated_at
  ) values (
    doc->>'source_key',
    doc->>'title',
    doc->>'generated_label',
    nullif(doc->>'window_start', '')::date,
    nullif(doc->>'window_end', '')::date,
    coalesce(doc->'tiers', '[]'::jsonb),
    coalesce(doc->'counts', '{}'::jsonb),
    coalesce(doc->'meta', '{}'::jsonb),
    coalesce(doc->'standouts', '{}'::jsonb),
    doc->>'summary',
    p_actor,
    now()
  )
  on conflict (source_key) do update set
    title = excluded.title,
    generated_label = excluded.generated_label,
    window_start = excluded.window_start,
    window_end = excluded.window_end,
    tiers = excluded.tiers,
    counts = excluded.counts,
    meta = excluded.meta,
    standouts = excluded.standouts,
    summary = excluded.summary,
    imported_by = excluded.imported_by,
    updated_at = now()
  returning id into rid;

  select count(*) into already
  from public.claim_game_value_entries existing
  where existing.entry_key in (select item->>'entry_key' from jsonb_array_elements(entries) item);

  insert into public.claim_game_value_entries (
    report_id, entry_key, horse_name, tier, standout, standout_rank, sort_index,
    breeding_future_category, sex, sex_line, is_gelding, age,
    track_name, track_slug, race_date, race_number, program,
    post_time, post_time_local, distance_surface, race_conditions, restrictions,
    claiming_price, purse_text, purse_amount, is_optional_claiming,
    trainer, jockey, sire, dam, dam_sire, pedigree_line, pedigree_status, pedigree_source,
    own_black_type_confirmed, own_black_type_text, own_black_type_source,
    first_dam, record_text, earnings_usd, earnings_to_tag,
    sales_history, sale_to_tag, why_value, value_score, risk_flags,
    also_eligible, scratched, scratch_note, is_mto, re_entered, re_entered_note,
    layoff, vets_list, not_checked, not_checked_notes, sources,
    stayblz_profile_url, stayblz, equibase_status, hrn_url, entries_source, formfav_code,
    raw, updated_at
  )
  select
    rid,
    item->>'entry_key',
    item->>'horse_name',
    item->>'tier',
    coalesce((item->>'standout')::boolean, false),
    (item->>'standout_rank')::integer,
    coalesce((item->>'sort_index')::integer, 0),
    item->>'breeding_future_category',
    item->>'sex',
    item->>'sex_line',
    (item->>'is_gelding')::boolean,
    (item->>'age')::integer,
    item->>'track_name',
    item->>'track_slug',
    (item->>'race_date')::date,
    (item->>'race_number')::integer,
    item->>'program',
    item->>'post_time',
    item->>'post_time_local',
    item->>'distance_surface',
    item->>'race_conditions',
    item->>'restrictions',
    (item->>'claiming_price')::integer,
    item->>'purse_text',
    (item->>'purse_amount')::integer,
    coalesce((item->>'is_optional_claiming')::boolean, false),
    item->>'trainer',
    item->>'jockey',
    item->>'sire',
    item->>'dam',
    item->>'dam_sire',
    item->>'pedigree_line',
    item->>'pedigree_status',
    item->>'pedigree_source',
    (item->>'own_black_type_confirmed')::boolean,
    item->>'own_black_type_text',
    item->>'own_black_type_source',
    coalesce(item->'first_dam', '{}'::jsonb),
    item->>'record_text',
    (item->>'earnings_usd')::integer,
    (item->>'earnings_to_tag')::numeric,
    coalesce(item->'sales_history', '{}'::jsonb),
    (item->>'sale_to_tag')::numeric,
    item->>'why_value',
    (item->>'value_score')::integer,
    coalesce(item->'risk_flags', '[]'::jsonb),
    coalesce((item->>'also_eligible')::boolean, false),
    coalesce((item->>'scratched')::boolean, false),
    item->>'scratch_note',
    coalesce((item->>'is_mto')::boolean, false),
    coalesce((item->>'re_entered')::boolean, false),
    item->>'re_entered_note',
    coalesce(item->'layoff', '{}'::jsonb),
    coalesce(item->'vets_list', '{}'::jsonb),
    coalesce(item->'not_checked', '[]'::jsonb),
    coalesce(item->'not_checked_notes', '[]'::jsonb),
    coalesce(item->'sources', '{}'::jsonb),
    item->>'stayblz_profile_url',
    coalesce(item->'stayblz', '{}'::jsonb),
    item->>'equibase_status',
    item->>'hrn_url',
    item->>'entries_source',
    item->>'formfav_code',
    coalesce(item->'raw', '{}'::jsonb),
    now()
  from jsonb_array_elements(entries) item
  on conflict (entry_key) do update set
    report_id = excluded.report_id,
    horse_name = excluded.horse_name,
    tier = excluded.tier,
    standout = excluded.standout,
    standout_rank = excluded.standout_rank,
    sort_index = excluded.sort_index,
    breeding_future_category = excluded.breeding_future_category,
    sex = excluded.sex,
    sex_line = excluded.sex_line,
    is_gelding = excluded.is_gelding,
    age = excluded.age,
    track_name = excluded.track_name,
    track_slug = excluded.track_slug,
    race_date = excluded.race_date,
    race_number = excluded.race_number,
    program = excluded.program,
    post_time = excluded.post_time,
    post_time_local = excluded.post_time_local,
    distance_surface = excluded.distance_surface,
    race_conditions = excluded.race_conditions,
    restrictions = excluded.restrictions,
    claiming_price = excluded.claiming_price,
    purse_text = excluded.purse_text,
    purse_amount = excluded.purse_amount,
    is_optional_claiming = excluded.is_optional_claiming,
    trainer = excluded.trainer,
    jockey = excluded.jockey,
    sire = excluded.sire,
    dam = excluded.dam,
    dam_sire = excluded.dam_sire,
    pedigree_line = excluded.pedigree_line,
    pedigree_status = excluded.pedigree_status,
    pedigree_source = excluded.pedigree_source,
    own_black_type_confirmed = excluded.own_black_type_confirmed,
    own_black_type_text = excluded.own_black_type_text,
    own_black_type_source = excluded.own_black_type_source,
    first_dam = excluded.first_dam,
    record_text = excluded.record_text,
    earnings_usd = excluded.earnings_usd,
    earnings_to_tag = excluded.earnings_to_tag,
    sales_history = excluded.sales_history,
    sale_to_tag = excluded.sale_to_tag,
    why_value = excluded.why_value,
    value_score = excluded.value_score,
    risk_flags = excluded.risk_flags,
    also_eligible = excluded.also_eligible,
    scratched = excluded.scratched,
    scratch_note = excluded.scratch_note,
    is_mto = excluded.is_mto,
    re_entered = excluded.re_entered,
    re_entered_note = excluded.re_entered_note,
    layoff = excluded.layoff,
    vets_list = excluded.vets_list,
    not_checked = excluded.not_checked,
    not_checked_notes = excluded.not_checked_notes,
    sources = excluded.sources,
    stayblz_profile_url = excluded.stayblz_profile_url,
    stayblz = excluded.stayblz,
    equibase_status = excluded.equibase_status,
    hrn_url = excluded.hrn_url,
    entries_source = excluded.entries_source,
    formfav_code = excluded.formfav_code,
    raw = excluded.raw,
    updated_at = now();

  delete from public.claim_game_value_entries stale
  where stale.report_id = rid
    and not exists (
      select 1 from jsonb_array_elements(entries) item
      where item->>'entry_key' = stale.entry_key
    );
  get diagnostics removed = row_count;

  saved := jsonb_array_length(entries);
  update public.claim_game_value_reports
  set entry_count = (select count(*) from public.claim_game_value_entries where report_id = rid),
      updated_at = now()
  where id = rid;

  return jsonb_build_object(
    'reportId', rid,
    'saved', saved,
    'inserted', greatest(saved - already, 0),
    'updated', least(already, saved),
    'removed', removed
  );
end;
$fn$;

alter table public.claim_game_value_reports enable row level security;
alter table public.claim_game_value_entries enable row level security;
alter table public.claim_game_value_actions enable row level security;

revoke all on public.claim_game_value_reports, public.claim_game_value_entries, public.claim_game_value_actions
  from public, anon, authenticated;
grant select, insert, update, delete on public.claim_game_value_reports, public.claim_game_value_entries, public.claim_game_value_actions
  to service_role;

revoke all on function public.claim_game_import_value_report(text, uuid) from public, anon, authenticated;
grant execute on function public.claim_game_import_value_report(text, uuid) to service_role;

notify pgrst, 'reload schema';
commit;
