-- Removes formfav_archive added by 202612120001_formfav_archive.sql.
-- Does not drop the snapshot or catalog tables from 202612270002_formfav_archive.sql.

begin;

drop table if exists public.formfav_archive;

commit;
