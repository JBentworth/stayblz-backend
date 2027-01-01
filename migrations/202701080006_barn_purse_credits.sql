-- Store the credit charges created when a confirmed purse start credits owner bills.
-- Additive. Not applied by deploy.

begin;

alter table public.barn_purse_starts
  add column if not exists credited_charge_ids jsonb not null default '[]'::jsonb;

notify pgrst, 'reload schema';
commit;
