-- Let lookup jobs cover racing horses as well as owner and community horses.
-- Additive. Not applied by deploy. Pair: 202701070007_horse_lookup_jobs_racing.down.sql
begin;

alter table public.horse_public_lookup_jobs
  add column if not exists id uuid default gen_random_uuid();

update public.horse_public_lookup_jobs
set id = gen_random_uuid()
where id is null;

alter table public.horse_public_lookup_jobs
  alter column id set not null,
  alter column id set default gen_random_uuid();

alter table public.horse_public_lookup_jobs
  drop constraint if exists horse_public_lookup_jobs_pkey;

alter table public.horse_public_lookup_jobs
  alter column owner_horse_id drop not null;

alter table public.horse_public_lookup_jobs
  add column if not exists racing_horse_id uuid references public.racing_horses(id) on delete cascade;

alter table public.horse_public_lookup_jobs
  add column if not exists horse_kind text not null default 'owner';

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'horse_public_lookup_jobs_pkey'
      and conrelid = 'public.horse_public_lookup_jobs'::regclass
  ) then
    alter table public.horse_public_lookup_jobs
      add constraint horse_public_lookup_jobs_pkey primary key (id);
  end if;
  if not exists (
    select 1 from pg_constraint
    where conname = 'horse_public_lookup_jobs_kind_check'
      and conrelid = 'public.horse_public_lookup_jobs'::regclass
  ) then
    alter table public.horse_public_lookup_jobs
      add constraint horse_public_lookup_jobs_kind_check
      check (horse_kind in ('owner', 'racing'));
  end if;
  if not exists (
    select 1 from pg_constraint
    where conname = 'horse_public_lookup_jobs_one_horse'
      and conrelid = 'public.horse_public_lookup_jobs'::regclass
  ) then
    alter table public.horse_public_lookup_jobs
      add constraint horse_public_lookup_jobs_one_horse
      check (
        (horse_kind = 'owner' and owner_horse_id is not null and racing_horse_id is null)
        or (horse_kind = 'racing' and racing_horse_id is not null and owner_horse_id is null)
      );
  end if;
end $$;

alter table public.horse_public_lookup_jobs
  drop constraint if exists horse_public_lookup_jobs_attempts_check;

alter table public.horse_public_lookup_jobs
  add constraint horse_public_lookup_jobs_attempts_check
  check (attempts between 0 and 1000);

create unique index if not exists horse_public_lookup_jobs_owner
  on public.horse_public_lookup_jobs (owner_horse_id)
  where owner_horse_id is not null;

create unique index if not exists horse_public_lookup_jobs_racing
  on public.horse_public_lookup_jobs (racing_horse_id)
  where racing_horse_id is not null;

create index if not exists horse_public_lookup_jobs_retry
  on public.horse_public_lookup_jobs (status, next_retry_at);

notify pgrst, 'reload schema';
commit;
