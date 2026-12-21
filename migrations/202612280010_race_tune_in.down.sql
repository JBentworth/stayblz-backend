-- Removes the tune-in kind and audience function. Restores racing_alert_wanted
-- to the 202611240001 definition (entry, scratch, change, result, workout).
-- Does not delete saved alerts, follows, or race data.
-- Apply only after this API is no longer deployed, and only with approval.

begin;

drop function if exists public.race_tune_in_audience(text, text);

delete from public.notification_kinds where kind = 'race_tune_in';

create or replace function public.racing_alert_wanted(p_user uuid, p_kind text) returns boolean
language sql stable set search_path = '' as $$
  select coalesce((select case p_kind
      when 'race_entry' then p.entry_alerts when 'race_scratch' then p.entry_alerts when 'race_change' then p.entry_alerts
      when 'race_result' then p.result_alerts when 'workout' then p.workout_alerts else false end
    from public.racing_preferences p where p.user_id = p_user), true)
$$;

revoke all on function public.racing_alert_wanted(uuid, text) from public, anon, authenticated;
grant execute on function public.racing_alert_wanted(uuid, text) to service_role;

notify pgrst, 'reload schema';
commit;
