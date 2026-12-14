-- Dam lookups (a foal of the 2nd or 3rd dam, and a dam-name search) filter dam_key alone.
-- The parents index leads with sire_key, so it does not serve that filter.
begin;

create index if not exists auction_hip_index_dam
  on public.auction_hip_index (dam_key);

notify pgrst, 'reload schema';
commit;
