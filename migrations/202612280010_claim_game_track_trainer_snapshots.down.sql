-- Removes monthly Claim Game trainer snapshots only. Does not delete race cards,
-- race-card entries, Claim Game consent, or other Claim Game tables.
-- Apply only after this API is no longer deployed, and only with approval.

begin;

drop table if exists public.claim_game_track_trainer_snapshots;

notify pgrst, 'reload schema';
commit;
