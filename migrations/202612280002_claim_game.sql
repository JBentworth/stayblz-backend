-- NOT applied to production. Apply after 202612280001_billing_client_stayblz_invites.sql. Safe to re-run.
--
-- Claim Game: Stayblz's paid claiming-race scouting workbench.
-- Consent rows are the permanent record of the Stayblz price the person approved.
-- Nothing here charges a card, and nothing here stores a horse Stayblz did not already have
-- or a scout brief an admin or barn owner published.
-- Historical races are not a Claim Game product. The API refuses them.

begin;

create table if not exists public.claim_game_consents (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  consent_version text not null check (char_length(btrim(consent_version)) between 1 and 40),
  price_cents integer not null check (price_cents between 0 and 100000000),
  currency text not null default 'usd' check (currency = 'usd'),
  consent_text text not null check (char_length(btrim(consent_text)) between 1 and 2000),
  accepted_at timestamptz not null default now(),
  ip_hash text check (ip_hash is null or ip_hash ~ '^[a-f0-9]{64}$'),
  user_agent text check (user_agent is null or char_length(user_agent) <= 300)
);

create index if not exists claim_game_consents_user
  on public.claim_game_consents (user_id, consent_version, accepted_at desc);

create table if not exists public.claim_game_profiles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  min_claim_price integer check (min_claim_price is null or (min_claim_price >= 0 and min_claim_price <= 2000000000)),
  max_claim_price integer check (max_claim_price is null or (max_claim_price >= 0 and max_claim_price <= 2000000000)),
  sex_filter text check (sex_filter is null or char_length(sex_filter) <= 40),
  target_stallion text check (target_stallion is null or char_length(target_stallion) <= 80),
  tracks jsonb not null default '[]'::jsonb check (jsonb_typeof(tracks) = 'array' and jsonb_array_length(tracks) <= 40),
  notify_on_match boolean not null default false,
  notify_before_post boolean not null default false,
  updated_at timestamptz not null default now(),
  check (min_claim_price is null or max_claim_price is null or min_claim_price <= max_claim_price)
);

create table if not exists public.claim_game_watchlist (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  horse_key text not null check (char_length(horse_key) between 3 and 180),
  horse_name text not null check (char_length(btrim(horse_name)) between 1 and 120),
  race_date date not null,
  track_name text check (track_name is null or char_length(track_name) <= 120),
  race_number integer check (race_number is null or race_number between 1 and 99),
  claiming_price integer check (claiming_price is null or (claiming_price > 0 and claiming_price <= 2000000000)),
  sire text check (sire is null or char_length(sire) <= 120),
  dam text check (dam is null or char_length(dam) <= 120),
  dam_sire text check (dam_sire is null or char_length(dam_sire) <= 120),
  equibase_url text check (equibase_url is null or equibase_url ~ '^https://'),
  scout_notes text check (scout_notes is null or char_length(scout_notes) <= 2000),
  cross_note text check (cross_note is null or char_length(cross_note) <= 2000),
  sales_checked boolean not null default false,
  vet_checked boolean not null default false,
  alert_before_post boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, horse_key)
);

create index if not exists claim_game_watchlist_user_date
  on public.claim_game_watchlist (user_id, race_date);

create table if not exists public.claim_game_scout_reports (
  id uuid primary key default gen_random_uuid(),
  report_date date not null,
  title text not null check (char_length(btrim(title)) between 1 and 160),
  scout_agent_name text not null default 'Danny' check (char_length(btrim(scout_agent_name)) between 1 and 40),
  total_races_scanned integer check (total_races_scanned is null or (total_races_scanned >= 0 and total_races_scanned <= 1000000)),
  total_horses_scanned integer check (total_horses_scanned is null or (total_horses_scanned >= 0 and total_horses_scanned <= 1000000)),
  claimers_found integer check (claimers_found is null or (claimers_found >= 0 and claimers_found <= 1000000)),
  status text not null default 'published' check (status in ('published', 'draft', 'archived')),
  summary_md text check (summary_md is null or char_length(summary_md) <= 20000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists claim_game_scout_reports_date
  on public.claim_game_scout_reports (report_date desc, created_at desc);

create table if not exists public.claim_game_scout_briefs (
  id uuid primary key default gen_random_uuid(),
  report_id uuid references public.claim_game_scout_reports(id) on delete set null,
  horse_key text not null unique check (char_length(horse_key) between 3 and 180),
  horse_name text not null check (char_length(btrim(horse_name)) between 1 and 120),
  sire text check (sire is null or char_length(sire) <= 120),
  dam text check (dam is null or char_length(dam) <= 120),
  dam_sire text check (dam_sire is null or char_length(dam_sire) <= 120),
  equibase_url text check (equibase_url is null or equibase_url ~ '^https://'),
  track_name text check (track_name is null or char_length(track_name) <= 120),
  race_number integer check (race_number is null or race_number between 1 and 99),
  race_date date not null,
  post_time text check (post_time is null or char_length(post_time) <= 40),
  claiming_price integer check (claiming_price is null or (claiming_price > 0 and claiming_price <= 2000000000)),
  claiming_label text check (claiming_label is null or char_length(claiming_label) <= 160),
  is_optional_claiming boolean not null default false,
  re_entered boolean not null default false,
  re_entered_note text check (re_entered_note is null or char_length(re_entered_note) <= 500),
  summary_notes text check (summary_notes is null or char_length(summary_notes) <= 8000),
  cross_notes text check (cross_notes is null or char_length(cross_notes) <= 2000),
  not_checked jsonb not null default '["sales","vet"]'::jsonb check (jsonb_typeof(not_checked) = 'array' and jsonb_array_length(not_checked) <= 8),
  review_status text not null default 'new' check (review_status in ('new', 'shortlisted', 'watching', 'claimed', 'dismissed')),
  manager_notes text check (manager_notes is null or char_length(manager_notes) <= 4000),
  published boolean not null default true,
  scout_agent_name text not null default 'Danny' check (char_length(btrim(scout_agent_name)) between 1 and 40),
  published_by_user_id uuid references auth.users(id) on delete set null,
  published_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists claim_game_scout_briefs_date
  on public.claim_game_scout_briefs (race_date, track_name);
create index if not exists claim_game_scout_briefs_report
  on public.claim_game_scout_briefs (report_id, review_status);

alter table public.claim_game_consents enable row level security;
alter table public.claim_game_profiles enable row level security;
alter table public.claim_game_watchlist enable row level security;
alter table public.claim_game_scout_reports enable row level security;
alter table public.claim_game_scout_briefs enable row level security;

revoke all on public.claim_game_consents, public.claim_game_profiles, public.claim_game_watchlist, public.claim_game_scout_reports, public.claim_game_scout_briefs
  from public, anon, authenticated;
grant select, insert, update, delete on public.claim_game_consents, public.claim_game_profiles, public.claim_game_watchlist, public.claim_game_scout_reports, public.claim_game_scout_briefs
  to service_role;

notify pgrst, 'reload schema';
commit;
