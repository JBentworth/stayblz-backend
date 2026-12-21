-- NOT applied to production. Apply after 202612030002_notifications_everywhere.sql
-- and 202611250001_horse_coowners.sql. Safe to re-run. Adds a notification kind and
-- a read-only audience function. Does not send alerts by itself.
--
-- Tune-in alerts 10 minutes before a followed horse's race. The API job stays off
-- unless FEATURE_RACE_TUNE_IN is exactly "on".

begin;

insert into public.notification_kinds (kind, category, legacy)
  values ('race_tune_in', 'racing', true)
  on conflict (kind) do update set category = excluded.category, legacy = excluded.legacy;

-- Same entry switch as a published entry: My racing → Alert settings.
create or replace function public.racing_alert_wanted(p_user uuid, p_kind text) returns boolean
language sql stable set search_path = '' as $$
  select coalesce((select case p_kind
      when 'race_entry' then p.entry_alerts
      when 'race_scratch' then p.entry_alerts
      when 'race_change' then p.entry_alerts
      when 'race_tune_in' then p.entry_alerts
      when 'race_result' then p.result_alerts
      when 'workout' then p.workout_alerts
      else false end
    from public.racing_preferences p where p.user_id = p_user), true)
$$;

-- Who may hear that this horse is about to run. Same relationships as race-data
-- entry alerts, plus a published racing-horse follow. The API never invents a
-- recipient: it only notifies ids this function returns.
create or replace function public.race_tune_in_audience(p_key text, p_name text)
returns jsonb
language sql stable security definer set search_path = '' as $$
  with hits as (
    select h.owner_id as uid
      from public.owner_horses h
     where p_key <> '' and h.formfav_key = p_key and h.formfav_alerts
    union
    select m.account_id
      from public.owner_horses h
      join public.owner_horse_members m on m.horse_id = h.id and m.status = 'accepted'
     where p_key <> '' and h.formfav_key = p_key and h.formfav_alerts
    union
    select vh.user_id
      from public.virtual_horses vh
     where p_key <> '' and vh.formfav_key = p_key and vh.user_id is not null
       and not exists (
         select 1 from public.virtual_horse_mutes m
          where m.horse_id = vh.id and m.user_id = vh.user_id)
    union
    select sm.user_id
      from public.virtual_horses vh
      join public.stable_memberships sm on sm.stable_id = vh.stable_id
     where p_key <> '' and vh.formfav_key = p_key and vh.stable_id is not null
       and not exists (
         select 1 from public.virtual_horse_mutes m
          where m.horse_id = vh.id and m.user_id = sm.user_id)
    union
    select f.user_id
      from public.racing_follows f
      join public.racing_horses rh on rh.id = f.horse_id
     where f.kind in ('horse', 'family')
       and p_name <> ''
       and lower(btrim(rh.name)) = lower(btrim(p_name))
  )
  select coalesce(jsonb_agg(distinct hits.uid), '[]'::jsonb)
    from hits
    join public.accounts a on a.id = hits.uid and a.status = 'active'
   where public.racing_alert_wanted(hits.uid, 'race_tune_in')
$$;

revoke all on function public.racing_alert_wanted(uuid, text) from public, anon, authenticated;
grant execute on function public.racing_alert_wanted(uuid, text) to service_role;
revoke all on function public.race_tune_in_audience(text, text) from public, anon, authenticated;
grant execute on function public.race_tune_in_audience(text, text) to service_role;

notify pgrst, 'reload schema';
commit;
