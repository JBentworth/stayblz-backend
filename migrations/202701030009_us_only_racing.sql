-- US-only racing cleanup. NOT applied by deploy. Apply by hand after review.
-- Removes non-US tracks, race days, workouts, FormFav cards, and related feed rows.
-- Keeps US tracks, including US tracks stored with a blank country.
-- Drops Canadian tracks stored with a blank country (Woodbine, Fort Erie, and the other known Canadian ovals).
-- Does not delete owner_horses, owner_horse_records, or My Horses rows.
-- Backup tables named us_only_bak_* hold every deleted row so the down file can restore them.
-- Safe to re-run: backups are created only when missing, and deletes are idempotent.

begin;

create or replace function public.us_only_fold(p_value text) returns text
language sql immutable as $$
  select trim(regexp_replace(lower(coalesce(p_value, '')), '[^a-z0-9]+', ' ', 'g'));
$$;

create or replace function public.us_only_canadian_track(p_code text, p_name text, p_slug text) returns boolean
language sql immutable as $$
  select
    upper(coalesce(p_code, '')) in ('WO','FE','HST','ASD','AJX','WOH','MOH','CMD','CTM','GPR','RED','TRR','NP','LBG')
    or public.us_only_fold(coalesce(p_slug, p_name, '')) in (
      'woodbine','woodbine mohawk','woodbine mohawk park','mohawk','fort erie','hastings','hastings park',
      'hastings racecourse','century mile','century downs','assiniboia downs','assiniboia','ajax downs',
      'flamboro downs','flamboro','western fair','western fair raceway','red shores','truro raceway','truro',
      'georgian downs','grand river raceway','rideau carleton','rideau carleton raceway','fraser downs',
      'northlands park','northlands','marquis downs','hippodrome 3r','trois rivieres','charlottetown'
    )
    or public.us_only_fold(coalesce(p_name, p_slug, '')) ~ '(^| )(woodbine|mohawk|fort erie|hastings|century mile|century downs|assiniboia|ajax downs|flamboro|western fair|red shores|truro|georgian downs|grand river|rideau carleton|fraser downs|northlands|marquis downs|charlottetown)( |$)';
$$;

create or replace function public.us_only_keep_racing_track(p_country text, p_code text, p_name text) returns boolean
language sql immutable as $$
  select
    not public.us_only_canadian_track(p_code, p_name, null)
    and (
      upper(btrim(coalesce(p_country, ''))) in ('US', 'USA')
      or (
        btrim(coalesce(p_country, '')) = ''
        and not public.us_only_canadian_track(p_code, p_name, null)
      )
    );
$$;

create or replace function public.us_only_keep_formfav_country(p_country text) returns boolean
language sql immutable as $$
  select lower(btrim(coalesce(p_country, ''))) in ('', 'us', 'usa');
$$;

create or replace function public.us_only_keep_profile_country(p_country text) returns boolean
language sql immutable as $$
  select
    lower(btrim(coalesce(p_country, ''))) in (
      '', 'us', 'usa',
      'al','ak','az','ar','co','ct','de','dc','fl','ga','hi','id','il','in','ia','ks','ky','la','me','md','ma',
      'mi','mn','ms','mo','mt','ne','nv','nh','nj','nm','ny','nc','nd','oh','ok','or','pa','ri','sc','sd','tn',
      'tx','ut','vt','va','wa','wv','wi','wy'
    );
$$;

create table if not exists public.us_only_cleanup_flags (
  id bigint generated always as identity primary key,
  kind text not null,
  horse_id uuid,
  horse_name text,
  detail text not null,
  created_at timestamptz not null default now()
);

-- ----- racing_tracks and children -----
create table if not exists public.us_only_bak_racing_tracks as
  select * from public.racing_tracks where not public.us_only_keep_racing_track(country, code, name);

create table if not exists public.us_only_bak_racing_days as
  select d.* from public.racing_days d
  join public.us_only_bak_racing_tracks t on t.id = d.track_id;

create table if not exists public.us_only_bak_racing_races as
  select r.* from public.racing_races r
  join public.us_only_bak_racing_days d on d.id = r.day_id;

create table if not exists public.us_only_bak_racing_runners as
  select rr.* from public.racing_runners rr
  join public.us_only_bak_racing_races r on r.id = rr.race_id;

create table if not exists public.us_only_bak_racing_workouts as
  select w.* from public.racing_workouts w
  join public.us_only_bak_racing_tracks t on t.id = w.track_id;

create table if not exists public.us_only_bak_racing_horse_history as
  select h.* from public.racing_horse_history h
  where public.us_only_canadian_track(h.track_code, h.track_name, null)
     or exists (
       select 1 from public.racing_tracks t
       where t.code = h.track_code
         and not public.us_only_keep_racing_track(t.country, t.code, t.name)
     )
     or (
       not exists (
         select 1 from public.racing_tracks t
         where public.us_only_keep_racing_track(t.country, t.code, t.name)
           and (t.code = h.track_code or public.us_only_fold(t.name) = public.us_only_fold(h.track_name))
       )
       and public.us_only_fold(h.track_name) not in (
         'oaklawn park','canterbury park','kentucky downs','fonner park','remington park','emerald downs',
         'sunland park','sunray park','retama park','horsemen s park','arizona downs','zia park',
         'tampa bay downs','legacy downs','energy downs 307 horse racing','gulfstream park','belmont park',
         'santa anita','santa anita park','churchill downs','keeneland','saratoga','parx racing','laurel park'
       )
       and upper(h.track_code) not in (
         'OP','CBY','KD','FON','RP','EMD','SUN','SRP','RET','HPO','AZD','ZIA','TBD','LEG','EDR','GUPA','BEPA',
         'SA','GP','CD','BEL','KEE','SAR','PRX','LRL','TAM','CT','DED','FL','MVR','MNR','DEL','ELP','EVD','FG',
         'FP','IND','LS','LAD','MTH','PEN','PID','TDN','TP','CNL','BTP'
       )
     );

-- Flag My Horses rows that mention a Canadian track. Those rows are kept.
insert into public.us_only_cleanup_flags (kind, horse_id, horse_name, detail)
select 'owner_horse_record_non_us_track', oh.id, oh.name,
       'owner_horse_records track ' || r.track || ' on ' || r.race_date::text
from public.owner_horse_records r
join public.owner_horses oh on oh.id = r.horse_id
where public.us_only_canadian_track(null, r.track, null)
  and not exists (
    select 1 from public.us_only_cleanup_flags f
    where f.kind = 'owner_horse_record_non_us_track' and f.horse_id = oh.id and f.detail = 'owner_horse_records track ' || r.track || ' on ' || r.race_date::text
  );

insert into public.us_only_cleanup_flags (kind, horse_id, horse_name, detail)
select 'owner_horse_formfav_link', oh.id, oh.name, 'formfav_key ' || oh.formfav_key
from public.owner_horses oh
where oh.formfav_key is not null
  and not exists (
    select 1 from public.us_only_cleanup_flags f
    where f.kind = 'owner_horse_formfav_link' and f.horse_id = oh.id
  );

-- Workouts restrict on track_id, so they go before tracks. Days restrict on track_id; races and runners cascade from days.
delete from public.racing_workouts w
using public.us_only_bak_racing_workouts b
where w.id = b.id;

delete from public.racing_days d
using public.us_only_bak_racing_days b
where d.id = b.id;

delete from public.racing_horse_history h
using public.us_only_bak_racing_horse_history b
where h.id = b.id;

delete from public.racing_tracks t
using public.us_only_bak_racing_tracks b
where t.id = b.id;

-- ----- FormFav history -----
create table if not exists public.us_only_bak_formfav_races as
  select * from public.formfav_races where not public.us_only_keep_formfav_country(country)
     or public.us_only_canadian_track(null, track, slug);

create table if not exists public.us_only_bak_formfav_starts as
  select s.* from public.formfav_starts s
  join public.us_only_bak_formfav_races r on r.id = s.race_id;

delete from public.formfav_races r
using public.us_only_bak_formfav_races b
where r.id = b.id;

-- ----- FormFav catalog -----
create table if not exists public.us_only_bak_formfav_meetings as
  select * from public.formfav_meetings
  where not public.us_only_keep_formfav_country(country)
     or public.us_only_canadian_track(null, track, slug);

create table if not exists public.us_only_bak_formfav_cards as
  select * from public.formfav_cards
  where not public.us_only_keep_formfav_country(country)
     or public.us_only_canadian_track(null, track, slug);

create table if not exists public.us_only_bak_formfav_entries as
  select e.* from public.formfav_entries e
  where exists (
    select 1 from public.us_only_bak_formfav_cards c
    where c.code = e.code and c.race_date = e.race_date and c.slug = e.slug
  )
  or public.us_only_canadian_track(null, null, e.slug);

create table if not exists public.us_only_bak_formfav_predictions as
  select p.* from public.formfav_predictions p
  where exists (
    select 1 from public.us_only_bak_formfav_cards c
    where c.code = p.code and c.race_date = p.race_date and c.slug = p.slug
  )
  or public.us_only_canadian_track(null, null, p.slug);

create table if not exists public.us_only_bak_formfav_track_bias as
  select * from public.formfav_track_bias
  where not public.us_only_keep_formfav_country(country)
     or public.us_only_canadian_track(null, track, null);

create table if not exists public.us_only_bak_formfav_horse_profiles as
  select * from public.formfav_horse_profiles
  where not public.us_only_keep_profile_country(country);

create table if not exists public.us_only_bak_formfav_archive as
  select * from public.formfav_archive
  where country is not null
    and (
      not public.us_only_keep_formfav_country(country)
      or public.us_only_canadian_track(null, track, track)
    );

delete from public.formfav_entries e
using public.us_only_bak_formfav_entries b
where e.id = b.id;

delete from public.formfav_predictions p
using public.us_only_bak_formfav_predictions b
where p.id = b.id;

delete from public.formfav_cards c
using public.us_only_bak_formfav_cards b
where c.id = b.id;

delete from public.formfav_meetings m
using public.us_only_bak_formfav_meetings b
where m.id = b.id;

delete from public.formfav_track_bias t
using public.us_only_bak_formfav_track_bias b
where t.id = b.id;

delete from public.formfav_horse_profiles p
using public.us_only_bak_formfav_horse_profiles b
where p.horse_key = b.horse_key;

delete from public.formfav_archive a
using public.us_only_bak_formfav_archive b
where a.id = b.id;

-- ----- entries ahead and results archive -----
create table if not exists public.us_only_bak_entries_ahead_cards as
  select * from public.entries_ahead_cards
  where country <> 'us' or public.us_only_canadian_track(null, track_name, track_slug);

create table if not exists public.us_only_bak_results_archive_races as
  select * from public.results_archive_races
  where country <> 'us' or public.us_only_canadian_track(track_code, track_name, track_slug);

delete from public.entries_ahead_cards e
using public.us_only_bak_entries_ahead_cards b
where e.race_date = b.race_date and e.code = b.code and e.track_slug = b.track_slug;

delete from public.results_archive_races r
using public.us_only_bak_results_archive_races b
where r.race_date = b.race_date and r.track_slug = b.track_slug and r.code = b.code and r.race_number = b.race_number;

do $$ declare t text; begin
  foreach t in array array[
    'us_only_cleanup_flags',
    'us_only_bak_racing_tracks',
    'us_only_bak_racing_days',
    'us_only_bak_racing_races',
    'us_only_bak_racing_runners',
    'us_only_bak_racing_workouts',
    'us_only_bak_racing_horse_history',
    'us_only_bak_formfav_races',
    'us_only_bak_formfav_starts',
    'us_only_bak_formfav_meetings',
    'us_only_bak_formfav_cards',
    'us_only_bak_formfav_entries',
    'us_only_bak_formfav_predictions',
    'us_only_bak_formfav_track_bias',
    'us_only_bak_formfav_horse_profiles',
    'us_only_bak_formfav_archive',
    'us_only_bak_entries_ahead_cards',
    'us_only_bak_results_archive_races'
  ] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
  end loop;
end $$;

revoke all on function public.us_only_fold(text) from public, anon, authenticated;
revoke all on function public.us_only_canadian_track(text, text, text) from public, anon, authenticated;
revoke all on function public.us_only_keep_racing_track(text, text, text) from public, anon, authenticated;
revoke all on function public.us_only_keep_formfav_country(text) from public, anon, authenticated;
revoke all on function public.us_only_keep_profile_country(text) from public, anon, authenticated;
grant execute on function public.us_only_fold(text) to service_role;
grant execute on function public.us_only_canadian_track(text, text, text) to service_role;
grant execute on function public.us_only_keep_racing_track(text, text, text) to service_role;
grant execute on function public.us_only_keep_formfav_country(text) to service_role;
grant execute on function public.us_only_keep_profile_country(text) to service_role;
revoke all on sequence public.us_only_cleanup_flags_id_seq from public, anon, authenticated;
grant usage, select on sequence public.us_only_cleanup_flags_id_seq to service_role;

notify pgrst, 'reload schema';
commit;
