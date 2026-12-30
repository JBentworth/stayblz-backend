-- Restores owner-horse lookup jobs as the primary key. Racing-horse jobs are removed.
begin;

delete from public.horse_public_lookup_jobs
where racing_horse_id is not null or owner_horse_id is null;

drop index if exists public.horse_public_lookup_jobs_retry;
drop index if exists public.horse_public_lookup_jobs_racing;
drop index if exists public.horse_public_lookup_jobs_owner;

alter table public.horse_public_lookup_jobs
  drop constraint if exists horse_public_lookup_jobs_one_horse;
alter table public.horse_public_lookup_jobs
  drop constraint if exists horse_public_lookup_jobs_kind_check;
alter table public.horse_public_lookup_jobs
  drop constraint if exists horse_public_lookup_jobs_pkey;
alter table public.horse_public_lookup_jobs
  drop constraint if exists horse_public_lookup_jobs_attempts_check;

alter table public.horse_public_lookup_jobs
  drop column if exists racing_horse_id,
  drop column if exists horse_kind,
  drop column if exists id;

alter table public.horse_public_lookup_jobs
  alter column owner_horse_id set not null;

alter table public.horse_public_lookup_jobs
  add constraint horse_public_lookup_jobs_pkey primary key (owner_horse_id);

alter table public.horse_public_lookup_jobs
  add constraint horse_public_lookup_jobs_attempts_check
  check (attempts between 0 and 20);

notify pgrst, 'reload schema';
commit;
