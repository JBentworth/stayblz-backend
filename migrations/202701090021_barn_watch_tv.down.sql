-- Drops only the Barn Watch TV pairing tables and functions added by 202701090021.
drop function if exists public.barn_watch_tv_create_session(uuid, uuid, text, text, uuid, timestamptz);
drop function if exists public.barn_watch_tv_claim_pairing(uuid, text, text, uuid, timestamptz);
drop function if exists public.barn_watch_tv_active_count(uuid);
drop function if exists public.barn_watch_tv_lock_barn(uuid);
drop table if exists public.barn_watch_tv_pairings;
drop table if exists public.barn_watch_tv_sessions;
