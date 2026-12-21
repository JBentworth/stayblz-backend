-- Removes the results archive only. FormFav meetings, cards, and results stay.

begin;

drop table if exists public.results_archive_races;
drop table if exists public.results_archive_days;

notify pgrst, 'reload schema';

commit;
