begin;

drop index if exists public.repro_pregnancies_live_stable;
drop index if exists public.repro_pregnancies_live_mare;

alter table public.repro_pregnancies drop column if exists deleted_by;
alter table public.repro_pregnancies drop column if exists deleted_at;

notify pgrst, 'reload schema';
commit;
