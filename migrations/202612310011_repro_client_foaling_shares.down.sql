-- Drops Client Foaling Tracker share tables added by 202612310011.
-- Apply only after this API is no longer deployed, and only with approval.
-- Leaves public.repro_client_shares (one-horse report tokens) in place.

begin;

drop table if exists public.repro_client_foaling_share_mares;
drop table if exists public.repro_client_foaling_shares;

notify pgrst, 'reload schema';
commit;
