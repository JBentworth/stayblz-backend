-- Reverses 202612270003_hrn_race_money.sql. Drops the HRN cache. Does not clear prize or claiming
-- values already copied onto formfav_cards.

begin;

drop function if exists public.hrn_money_load(text, date);
drop function if exists public.hrn_money_save(text, date, text, jsonb, text);
drop table if exists public.hrn_race_days;

notify pgrst, 'reload schema';

commit;
