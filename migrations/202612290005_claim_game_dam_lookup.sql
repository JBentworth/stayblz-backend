-- NOT applied to production. Apply after 202612290004_claim_game_pedigree_cache.sql.
-- Deploy does not apply this file. Safe to re-run.
--
-- Adds permanent Gemini dam-lookup fields to the pedigree cache. A dam with
-- own_checked true is never looked up again. Null stakes flags stay unknown.
-- Source URLs and model metadata are stored with the row. Nothing is invented.

begin;

alter table public.claim_game_pedigree_cache
  add column if not exists own_stakes_winner boolean,
  add column if not exists own_stakes_placed boolean,
  add column if not exists checked_at timestamptz,
  add column if not exists source_urls text check (source_urls is null or char_length(source_urls) <= 2000),
  add column if not exists lookup_meta jsonb;

notify pgrst, 'reload schema';
commit;
