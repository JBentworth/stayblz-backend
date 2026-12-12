-- Reverses 202612120007_stallion_breeding_reports.sql only.
begin;
drop table if exists public.breeding_reports;
drop table if exists public.breeding_report_agents;
notify pgrst, 'reload schema';
commit;
