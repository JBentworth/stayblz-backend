-- Dam's sire on a member horse. Apply after 202612170001_catalog_dam_index.sql.
-- Additive. Not applied to production by this file. Existing rows stay null.
alter table public.owner_horses
  add column if not exists dam_sire text
    check (dam_sire is null or char_length(dam_sire) <= 80);

notify pgrst, 'reload schema';
