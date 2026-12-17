-- Sale-Day Shortlist & Buyer Workbook. Additive. Not applied by this file.
-- paid_feature_consents is created here if 202612260008 has not been applied yet.
begin;

create table if not exists public.paid_feature_consents (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  stable_id uuid references public.member_stables(id) on delete cascade,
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

alter table public.paid_feature_consents add column if not exists user_id uuid;
alter table public.paid_feature_consents add column if not exists stable_id uuid;
alter table public.paid_feature_consents add column if not exists feature_key text;
alter table public.paid_feature_consents add column if not exists price_summary text;
alter table public.paid_feature_consents add column if not exists price_cents integer;
alter table public.paid_feature_consents add column if not exists billing_unit text;
alter table public.paid_feature_consents add column if not exists terms_version text;
alter table public.paid_feature_consents add column if not exists accepted_at timestamptz;
alter table public.paid_feature_consents add column if not exists ip_address text;
alter table public.paid_feature_consents add column if not exists user_agent text;
alter table public.paid_feature_consents add column if not exists revoked_at timestamptz;

-- 202612260008 limits feature_key and billing_unit. Widen those checks so this workbook
-- can be stored beside texting, bank linking, collections, and mailed checks.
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
  check (feature_key in ('sms', 'bank_link', 'ai_collections', 'postgrid_mail', 'sale_shortlist_workbook'));

alter table public.paid_feature_consents
  add constraint paid_feature_consents_billing_unit_check
  check (billing_unit in ('per_segment', 'monthly', 'per_piece', 'per sale workbook'));

create index if not exists paid_feature_consents_user on public.paid_feature_consents (user_id, feature_key, accepted_at desc);

create table if not exists public.sale_shortlist_workbooks (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.accounts(id) on delete cascade,
  stable_id uuid references public.member_stables(id) on delete set null,
  auction_id uuid not null references public.auction_sales(id) on delete cascade,
  title text not null check (char_length(btrim(title)) between 1 and 160),
  buyer_profile text not null check (buyer_profile in ('tb_racing', 'qh_racing', 'pinhook', 'broodmare', 'barrel_performance')),
  budget_min_cents integer check (budget_min_cents is null or budget_min_cents >= 0),
  budget_max_cents integer check (budget_max_cents is null or budget_max_cents >= 0),
  incentive_filters jsonb not null default '{"tags":[]}'::jsonb check (jsonb_typeof(incentive_filters) = 'object'),
  age_sex_filters jsonb not null default '{"sexes":[]}'::jsonb check (jsonb_typeof(age_sex_filters) = 'object'),
  price_cents integer not null default 4900 check (price_cents >= 0),
  status text not null default 'active' check (status in ('active', 'archived')),
  billing_status text not null default 'approved' check (billing_status in ('approved', 'void')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (budget_min_cents is null or budget_max_cents is null or budget_min_cents <= budget_max_cents)
);

create index if not exists sale_shortlist_workbooks_user on public.sale_shortlist_workbooks (user_id, created_at desc);
create index if not exists sale_shortlist_workbooks_auction on public.sale_shortlist_workbooks (auction_id, user_id);

create table if not exists public.sale_shortlist_items (
  id uuid primary key default gen_random_uuid(),
  workbook_id uuid not null references public.sale_shortlist_workbooks(id) on delete cascade,
  hip_id uuid references public.auction_hips(id) on delete set null,
  rank integer not null check (rank between 1 and 5000),
  status text not null default 'shortlist' check (status in ('must_see', 'shortlist', 'watch', 'bid', 'bought', 'pass')),
  hip_number text not null default '' check (char_length(hip_number) <= 12),
  session_label text not null default '' check (char_length(session_label) <= 80),
  horse_name text not null default '' check (char_length(horse_name) <= 80),
  sire text not null default '' check (char_length(sire) <= 80),
  dam text not null default '' check (char_length(dam) <= 80),
  dam_sire text not null default '' check (char_length(dam_sire) <= 80),
  age_sex_color text not null default '' check (char_length(age_sex_color) <= 80),
  prospect_type text not null default '' check (char_length(prospect_type) <= 40),
  consignor_barn text not null default '' check (char_length(consignor_barn) <= 200),
  catalog_page_url text not null default '' check (catalog_page_url = '' or catalog_page_url ~ '^https://'),
  equibase_url text not null default '' check (equibase_url = '' or equibase_url ~ '^https://'),
  incentive_badges jsonb not null default '[]'::jsonb check (jsonb_typeof(incentive_badges) = 'array'),
  performance_record text not null default '' check (char_length(performance_record) <= 500),
  fit_summary text not null default '' check (char_length(fit_summary) <= 500),
  vet_disclosures text not null default '' check (char_length(vet_disclosures) <= 500),
  est_price_low_cents integer check (est_price_low_cents is null or est_price_low_cents >= 0),
  est_price_high_cents integer check (est_price_high_cents is null or est_price_high_cents >= 0),
  est_price_tier text not null default '' check (char_length(est_price_tier) <= 40),
  pricing_rationale text not null default '' check (char_length(pricing_rationale) <= 500),
  max_bid_cents integer check (max_bid_cents is null or max_bid_cents >= 0),
  actual_hammer_cents integer check (actual_hammer_cents is null or actual_hammer_cents >= 0),
  sale_day_notes text not null default '' check (char_length(sale_day_notes) <= 2000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists sale_shortlist_items_workbook on public.sale_shortlist_items (workbook_id, rank);

alter table public.paid_feature_consents enable row level security;
alter table public.sale_shortlist_workbooks enable row level security;
alter table public.sale_shortlist_items enable row level security;
revoke all on public.paid_feature_consents, public.sale_shortlist_workbooks, public.sale_shortlist_items from public, anon, authenticated;
grant select, insert, update, delete on public.paid_feature_consents, public.sale_shortlist_workbooks, public.sale_shortlist_items to service_role;

notify pgrst, 'reload schema';
commit;
