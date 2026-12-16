-- Mail a nomination check. Additive. Not applied to production by this file.
begin;

create table if not exists public.nomination_mailings (
  id uuid primary key,
  filled_form_id uuid not null references public.nomination_filled_forms(id) on delete cascade,
  account_id uuid not null references public.accounts(id) on delete cascade,
  status text not null check (status in ('mailed', 'refunded')),
  nomination_amount_cents int not null check (nomination_amount_cents >= 0),
  mailing_cost_cents int not null check (mailing_cost_cents >= 0),
  fee_cents int not null check (fee_cents >= 0),
  total_cents int not null check (total_cents >= 0),
  pages int not null check (pages between 1 and 50),
  acknowledged_final_at timestamptz not null,
  terms_version text not null check (char_length(terms_version) between 1 and 40),
  terms_text text not null check (char_length(terms_text) between 1 and 1000),
  charge_ref text not null default '' check (char_length(charge_ref) <= 80),
  refund_ref text not null default '' check (char_length(refund_ref) <= 80),
  postgrid_ref text not null default '' check (char_length(postgrid_ref) <= 80),
  created_at timestamptz not null default now()
);

create index if not exists nomination_mailings_form_idx on public.nomination_mailings (filled_form_id, created_at desc);

alter table public.nomination_mailings enable row level security;
revoke all on public.nomination_mailings from public, anon, authenticated;
grant select, insert, update, delete on public.nomination_mailings to service_role;

notify pgrst, 'reload schema';
commit;
