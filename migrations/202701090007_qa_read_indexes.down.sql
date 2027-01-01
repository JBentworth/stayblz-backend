-- Reverse 202701090007_qa_read_indexes.sql. Drops only the indexes this migration added.

begin;

drop index if exists public.horse_nominations_horse_race;
drop index if exists public.racing_horses_name_lower;

commit;
