-- Which care records a trainer, vet, or farrier was sent. Empty means none.
-- Owners and co-owners are not limited by this list.
alter table public.care_providers
  add column if not exists record_ids uuid[] not null default '{}';

notify pgrst, 'reload schema';
