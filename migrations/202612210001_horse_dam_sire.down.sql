-- Reverses 202612210001_horse_dam_sire.sql. Drops only that column.
alter table public.owner_horses drop column if exists dam_sire;

notify pgrst, 'reload schema';
