-- Undo Jameson product-feedback tables. Chat messages themselves are left alone.

begin;

drop table if exists public.jameson_feedback;
drop table if exists public.chat_jameson;

commit;
