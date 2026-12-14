begin;

drop index if exists public.auction_hip_index_dam;

notify pgrst, 'reload schema';
commit;
