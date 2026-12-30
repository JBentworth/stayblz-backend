-- Lets the $0.10 horse web lookup record a consent and a charge.
-- Additive repair of 202612280013, which is not on production.
-- Pair: 202701070004_horse_web_lookup_billing.down.sql
begin;

create table if not exists public.paid_feature_consents (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid references public.member_stables(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  feature_key text not null,
  price_summary text not null check (char_length(btrim(price_summary)) between 1 and 240),
  price_cents integer,
  billing_unit text not null,
  terms_version text not null check (char_length(btrim(terms_version)) between 1 and 40),
  accepted_at timestamptz not null default now(),
  ip_address text check (ip_address is null or char_length(ip_address) <= 80),
  user_agent text check (user_agent is null or char_length(user_agent) <= 300),
  revoked_at timestamptz
);

do $$
declare r record;
begin
  for r in
    select conname
    from pg_constraint
    where conrelid = 'public.paid_feature_consents'::regclass
      and contype = 'c'
      and (
        pg_get_constraintdef(oid) ilike '%feature_key%'
        or pg_get_constraintdef(oid) ilike '%billing_unit%'
      )
  loop
    execute format('alter table public.paid_feature_consents drop constraint %I', r.conname);
  end loop;
end $$;

alter table public.paid_feature_consents
  add constraint paid_feature_consents_feature_key_check
  check (feature_key in ('sms', 'bank_link', 'ai_collections', 'postgrid_mail', 'sale_shortlist_workbook', 'horse_web_lookup', 'barn_assistant'));

alter table public.paid_feature_consents
  add constraint paid_feature_consents_billing_unit_check
  check (billing_unit in ('per_segment', 'monthly', 'per_piece', 'per sale workbook', 'per_lookup'));

create table if not exists public.horse_web_lookup_charges (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  stable_id uuid references public.member_stables(id) on delete set null,
  horse_name text not null check (char_length(btrim(horse_name)) between 1 and 80),
  provider text not null check (provider in ('gemini', 'xai')),
  price_cents integer not null check (price_cents between 0 and 1000000),
  billed_cents integer not null check (billed_cents between 0 and 1000000),
  created_at timestamptz not null default now()
);

create index if not exists horse_web_lookup_charges_user
  on public.horse_web_lookup_charges (user_id, created_at desc);

alter table public.paid_feature_consents enable row level security;
alter table public.horse_web_lookup_charges enable row level security;
revoke all on public.paid_feature_consents from public, anon, authenticated;
revoke all on public.horse_web_lookup_charges from public, anon, authenticated;
grant select, insert, update, delete on public.paid_feature_consents to service_role;
grant select, insert, update, delete on public.horse_web_lookup_charges to service_role;

notify pgrst, 'reload schema';
commit;
