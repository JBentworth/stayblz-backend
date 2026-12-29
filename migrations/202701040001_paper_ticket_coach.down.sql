-- Drops paper-ticket coaching tables added by 202701040001_paper_ticket_coach.
-- Apply only after this API is no longer deployed, and only with approval.
begin;

drop table if exists public.paper_ticket_ai_logs;
drop table if exists public.paper_tickets;
drop table if exists public.paper_ticket_bankrolls;
drop table if exists public.paper_ticket_acks;

notify pgrst, 'reload schema';
commit;
