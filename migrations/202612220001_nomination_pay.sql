-- Nomination pay, phase 1: a fill-and-mail kit, plus an unused payment hook.
-- Apply after 202612210001_horse_dam_sire.sql. Additive. Not applied to production by this file.
begin;

alter table public.nomination_payees
  add column if not exists verified_at timestamptz;

-- How an official form is filled. field_map names horse and owner facts only.
create table if not exists public.nomination_form_templates (
  id uuid primary key default gen_random_uuid(),
  document_id uuid not null unique references public.nomination_documents(id) on delete cascade,
  race_id uuid not null references public.nomination_races(id) on delete cascade,
  strategy text not null default 'sheet' check (strategy in ('acroform', 'overlay', 'sheet')),
  field_map jsonb not null default '{"fields":[]}',
  mail_method text not null default '' check (mail_method in ('', 'mail', 'certified', 'registered', 'email', 'fax')),
  contact_email text not null default '' check (char_length(contact_email) <= 120),
  contact_fax text not null default '' check (char_length(contact_fax) <= 40),
  created_by uuid references public.accounts(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- A kit that was printed. The drawn signature is not stored.
create table if not exists public.nomination_filled_forms (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts(id) on delete cascade,
  horse_id uuid not null references public.owner_horses(id) on delete cascade,
  race_id uuid not null references public.nomination_races(id) on delete cascade,
  document_id uuid not null references public.nomination_documents(id) on delete cascade,
  template_id uuid references public.nomination_form_templates(id) on delete set null,
  deadline_id uuid references public.nomination_deadlines(id) on delete set null,
  strategy text not null check (strategy in ('acroform', 'overlay', 'sheet')),
  signed_at timestamptz not null,
  created_at timestamptz not null default now()
);
create index if not exists nomination_filled_forms_horse_idx on public.nomination_filled_forms (horse_id, created_at desc);

-- Hook for a later per-check payment. No bank or card numbers. No processor is chosen.
-- amount_cents is the check to the association. provider_cost_cents is the processor's price.
-- stayblz_fee_cents is copied from NOMINATION_CHECK_FEE_CENTS at the time the row is opened.
create table if not exists public.nomination_payments (
  id uuid primary key default gen_random_uuid(),
  filled_form_id uuid not null references public.nomination_filled_forms(id) on delete cascade,
  amount_cents int check (amount_cents is null or amount_cents >= 0),
  provider_cost_cents int check (provider_cost_cents is null or provider_cost_cents >= 0),
  stayblz_fee_cents int check (stayblz_fee_cents is null or stayblz_fee_cents >= 0),
  currency text not null default 'usd' check (currency ~ '^[a-z]{3}$'),
  provider text not null default '' check (char_length(provider) <= 40),
  provider_ref text not null default '' check (char_length(provider_ref) <= 80),
  status text not null default 'unstarted' check (status in ('unstarted', 'created', 'pending', 'canceled')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists nomination_payments_form_idx on public.nomination_payments (filled_form_id);

do $$
declare t text;
begin
  foreach t in array array['nomination_form_templates', 'nomination_filled_forms', 'nomination_payments'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
  end loop;
end $$;

notify pgrst, 'reload schema';
commit;
