-- Removes stored verified horse photos only. Does not delete owner horses,
-- auction hips, Claim Game picks, or public horse profiles.
-- Apply only after this API is no longer deployed, and only with approval.

begin;

drop table if exists public.horse_verified_photos;

notify pgrst, 'reload schema';
commit;
