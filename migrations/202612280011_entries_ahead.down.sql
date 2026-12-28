-- Removes the entries-ahead cache only. FormFav meetings, cards, and results stay.

begin;

drop table if exists public.entries_ahead_cards;
drop table if exists public.entries_ahead_scans;

notify pgrst, 'reload schema';

commit;
