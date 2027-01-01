-- Drops only the Barn Watch TV pairing tables and claim function added by 202701090017.
drop function if exists public.barn_watch_tv_claim_pairing(uuid, text, text, uuid, timestamptz);
drop table if exists public.barn_watch_tv_pairings;
drop table if exists public.barn_watch_tv_sessions;
