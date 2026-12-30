-- Drops the Jameson feedback tables added by 202701070001_jameson_feedback.
-- Apply only after this API is no longer deployed, and only with approval.
-- Removes captured feedback items and per-chat Jameson settings. Chat messages stay.
begin;

drop table if exists public.jameson_feedback;
drop table if exists public.jameson_channels;

notify pgrst, 'reload schema';
commit;
