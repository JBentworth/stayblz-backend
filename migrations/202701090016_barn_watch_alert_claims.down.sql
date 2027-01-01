drop function if exists public.barn_watch_finish_alert_pair(uuid, uuid, text, uuid, text, integer, integer);
drop function if exists public.barn_watch_claim_alert_pair(uuid, uuid, text, uuid, integer, integer);
drop function if exists public.barn_watch_finish_alert_pair(uuid, uuid, text, uuid, text);
drop function if exists public.barn_watch_claim_alert_pair(uuid, uuid, text, uuid);
drop table if exists public.barn_watch_alert_claims;
