-- Nominations calendar. Apply after 202612170001_catalog_dam_index.sql.
-- Additive. Not applied to production by this file. RLS on, no browser grants, service role only.
-- No race rows are seeded. Region names are filter labels only.
begin;

-- Foaling state and in-foal facts live on the member horse. A confirmed catalog hip is only a fallback.
alter table public.owner_horses
  add column if not exists state_bred text check (state_bred is null or state_bred ~ '^[A-Z]{2}$'),
  add column if not exists in_foal_to text check (in_foal_to is null or char_length(in_foal_to) <= 80),
  add column if not exists cover_date date;

create table if not exists public.nomination_regions (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique check (slug ~ '^[a-z0-9-]{2,40}$'),
  name text not null check (char_length(btrim(name)) between 2 and 80),
  sort int not null default 0
);

insert into public.nomination_regions (slug, name, sort) values
  ('california', 'California', 1),
  ('oklahoma', 'Oklahoma', 2),
  ('texas', 'Texas', 3),
  ('louisiana', 'Louisiana', 4),
  ('arizona-new-mexico', 'Arizona/New Mexico', 5),
  ('minnesota-iowa-indiana', 'Minnesota/Iowa/Indiana', 6),
  ('wyoming-idaho-utah-pnw', 'Wyoming/Idaho/Utah/PNW', 7)
on conflict (slug) do nothing;

create table if not exists public.nomination_tracks (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(btrim(name)) between 2 and 120),
  short_name text not null default '' check (char_length(short_name) <= 20),
  city text not null default '' check (char_length(city) <= 80),
  state text not null default '' check (char_length(state) <= 40),
  timezone text not null default '' check (char_length(timezone) <= 64),
  official_url text not null default '' check (official_url = '' or (char_length(official_url) <= 500 and official_url ~ '^https://')),
  created_at timestamptz not null default now()
);

create table if not exists public.nomination_payees (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(btrim(name)) between 1 and 160),
  payable_to text not null default '' check (char_length(payable_to) <= 160),
  address_line1 text not null default '' check (char_length(address_line1) <= 120),
  address_line2 text not null default '' check (char_length(address_line2) <= 120),
  city text not null default '' check (char_length(city) <= 80),
  state text not null default '' check (char_length(state) <= 40),
  zip text not null default '' check (char_length(zip) <= 20),
  phone text not null default '' check (char_length(phone) <= 40),
  email text not null default '' check (char_length(email) <= 120),
  accepted_methods text[] not null default '{}',
  card_fee_note text not null default '' check (char_length(card_fee_note) <= 200),
  certified_recommended boolean not null default false,
  notes text not null default '' check (char_length(notes) <= 500),
  source_url text not null default '' check (source_url = '' or (char_length(source_url) <= 500 and source_url ~ '^https://')),
  payment_url text not null default '' check (payment_url = '' or (char_length(payment_url) <= 500 and payment_url ~ '^https://')),
  payment_url_verified boolean not null default false,
  last_verified_on date,
  verified_by uuid references public.accounts(id) on delete set null,
  status text not null default 'draft' check (status in ('draft', 'verified', 'retired')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.nomination_races (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(btrim(name)) between 1 and 160),
  year int not null check (year between 1980 and 2100),
  grade text not null default '' check (char_length(grade) <= 20),
  track_id uuid references public.nomination_tracks(id) on delete set null,
  payee_id uuid references public.nomination_payees(id) on delete set null,
  eligibility_note text not null default '' check (char_length(eligibility_note) <= 200),
  distance text not null default '' check (char_length(distance) <= 40),
  purse_added_cents int check (purse_added_cents is null or purse_added_cents >= 0),
  purse_estimated_cents int check (purse_estimated_cents is null or purse_estimated_cents >= 0),
  trials_text text not null default '' check (char_length(trials_text) <= 120),
  finals_text text not null default '' check (char_length(finals_text) <= 120),
  race_date_start date,
  race_date_end date,
  form_url text not null default '' check (form_url = '' or (char_length(form_url) <= 500 and form_url ~ '^https://')),
  official_page_url text not null default '' check (official_page_url = '' or (char_length(official_page_url) <= 500 and official_page_url ~ '^https://')),
  status text not null default 'draft' check (status in ('draft', 'published', 'archived', 'cancelled')),
  source_kind text not null default 'admin' check (source_kind in ('official', 'association_email', 'calendar_lead', 'owner_suggested', 'admin')),
  source_url text not null default '' check (source_url = '' or (char_length(source_url) <= 500 and source_url ~ '^https://')),
  source_label text not null default '' check (char_length(source_label) <= 120),
  last_verified_on date,
  verified_by uuid references public.accounts(id) on delete set null,
  eligibility_breed text check (eligibility_breed is null or eligibility_breed in ('quarter_horse', 'thoroughbred')),
  eligibility_sexes text[] not null default '{}',
  foal_year_min int check (foal_year_min is null or foal_year_min between 1980 and 2100),
  foal_year_max int check (foal_year_max is null or foal_year_max between 1980 and 2100),
  age_min int check (age_min is null or age_min between 0 and 30),
  age_max int check (age_max is null or age_max between 0 and 30),
  state_bred text check (state_bred is null or state_bred ~ '^[A-Z]{2}$'),
  required_sire text not null default '' check (char_length(required_sire) <= 80),
  requires_sire_nomination boolean not null default false,
  nominates_unborn boolean not null default false,
  series_key text not null default '' check (series_key = '' or (char_length(series_key) <= 80 and series_key ~ '^[a-z0-9]+(-[a-z0-9]+)*$')),
  created_by uuid references public.accounts(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (race_date_start is null or race_date_end is null or race_date_start <= race_date_end),
  check (foal_year_min is null or foal_year_max is null or foal_year_min <= foal_year_max),
  check (age_min is null or age_max is null or age_min <= age_max)
);
create index if not exists nomination_races_status_idx on public.nomination_races (status, year, name);
create index if not exists nomination_races_series_idx on public.nomination_races (series_key) where series_key <> '';

create table if not exists public.nomination_race_regions (
  race_id uuid not null references public.nomination_races(id) on delete cascade,
  region_id uuid not null references public.nomination_regions(id) on delete cascade,
  primary key (race_id, region_id)
);

create table if not exists public.nomination_deadlines (
  id uuid primary key default gen_random_uuid(),
  race_id uuid not null references public.nomination_races(id) on delete cascade,
  seq int not null default 1 check (seq between 1 and 100),
  kind text not null check (kind in (
    'original_nomination', 'new_nomination', 'sustaining', 'late_nomination', 'late_payment',
    'double_payment', 'double_late', 'supplement', 'entry_fee', 'trial_entry_fee', 'other'
  )),
  label text not null default '' check (char_length(label) <= 120),
  due_on date,
  due_note text not null default '' check (char_length(due_note) <= 120),
  deadline_basis text not null default 'unknown' check (deadline_basis in ('postmark', 'received', 'postmark_or_walk_in', 'unknown')),
  postmark_grace_days int check (postmark_grace_days is null or postmark_grace_days between 0 and 30),
  postmark_grace_note text not null default '' check (char_length(postmark_grace_note) <= 200),
  latest_postmark_on date,
  amount_cents int check (amount_cents is null or amount_cents >= 0),
  amount_note text not null default '' check (char_length(amount_note) <= 120),
  condition text not null default 'always' check (condition in ('always', 'only_if_nominated', 'only_if_missed_prior', 'optional', 'late_only')),
  late_option_note text not null default '' check (char_length(late_option_note) <= 200),
  payee_id uuid references public.nomination_payees(id) on delete set null,
  payable_to_override text not null default '' check (char_length(payable_to_override) <= 160),
  how_to_pay text not null default '' check (char_length(how_to_pay) <= 200),
  how_to_pay_source_url text not null default '' check (how_to_pay_source_url = '' or (char_length(how_to_pay_source_url) <= 500 and how_to_pay_source_url ~ '^https://')),
  form_url text not null default '' check (form_url = '' or (char_length(form_url) <= 500 and form_url ~ '^https://')),
  applies_to text not null default 'horse' check (applies_to in ('horse', 'foal_crop')),
  foal_crop_year int check (foal_crop_year is null or foal_crop_year between 1980 and 2100),
  pay_supported boolean not null default false,
  pay_note text check (pay_note is null or char_length(pay_note) <= 200),
  source_kind text not null default 'admin' check (source_kind in ('official', 'association_email', 'calendar_lead', 'owner_suggested', 'admin')),
  source_url text not null default '' check (source_url = '' or (char_length(source_url) <= 500 and source_url ~ '^https://')),
  source_label text not null default '' check (char_length(source_label) <= 120),
  source_date date,
  last_verified_on date,
  verified_by uuid references public.accounts(id) on delete set null,
  verification text not null default 'unverified' check (verification in ('unverified', 'verified', 'disputed')),
  status text not null default 'draft' check (status in ('draft', 'published', 'superseded', 'cancelled')),
  superseded_by uuid,
  created_by uuid references public.accounts(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists nomination_deadlines_race_idx on public.nomination_deadlines (race_id, seq);
create unique index if not exists nomination_deadlines_dedupe on public.nomination_deadlines (
  race_id,
  kind,
  (coalesce(due_on, date '0001-01-01')),
  (coalesce(amount_cents, -1)),
  label
);

create table if not exists public.nomination_deadline_sources (
  id uuid primary key default gen_random_uuid(),
  deadline_id uuid not null references public.nomination_deadlines(id) on delete cascade,
  source_kind text not null check (source_kind in ('official', 'association_email', 'calendar_lead', 'owner_suggested', 'admin')),
  source_url text not null default '' check (char_length(source_url) <= 500),
  source_label text not null default '' check (char_length(source_label) <= 120),
  observed_on date,
  fields jsonb not null default '{}',
  note text not null default '' check (char_length(note) <= 300),
  created_at timestamptz not null default now()
);

create table if not exists public.nomination_change_log (
  id uuid primary key default gen_random_uuid(),
  entity text not null check (entity in ('race', 'deadline', 'payee', 'track', 'staging', 'correction', 'race_event')),
  entity_id uuid not null,
  changed_by uuid references public.accounts(id) on delete set null,
  changed_at timestamptz not null default now(),
  before jsonb not null default '{}',
  after jsonb not null default '{}',
  reason text not null default '' check (char_length(reason) <= 300)
);
create index if not exists nomination_change_log_entity_idx on public.nomination_change_log (entity, entity_id, changed_at desc);

create table if not exists public.nomination_corrections (
  id uuid primary key default gen_random_uuid(),
  race_id uuid references public.nomination_races(id) on delete cascade,
  deadline_id uuid references public.nomination_deadlines(id) on delete cascade,
  suggested_by uuid not null references public.accounts(id) on delete cascade,
  message text not null check (char_length(message) between 1 and 500),
  suggested_fields jsonb not null default '{}',
  status text not null default 'open' check (status in ('open', 'applied', 'declined')),
  decided_by uuid references public.accounts(id) on delete set null,
  decided_at timestamptz,
  decision_reason text not null default '' check (char_length(decision_reason) <= 300),
  created_at timestamptz not null default now(),
  check (race_id is not null or deadline_id is not null)
);
create index if not exists nomination_corrections_status_idx on public.nomination_corrections (status, created_at desc);

create table if not exists public.nomination_import_staging (
  id uuid primary key default gen_random_uuid(),
  batch_id uuid not null,
  sheet_tab text not null default '' check (char_length(sheet_tab) <= 80),
  row_number int not null check (row_number >= 1),
  raw jsonb not null default '{}',
  normalized jsonb not null default '{}',
  match_race_id uuid references public.nomination_races(id) on delete set null,
  match_deadline_id uuid references public.nomination_deadlines(id) on delete set null,
  state text not null default 'new' check (state in ('new', 'matched', 'conflict', 'skipped')),
  note text not null default '' check (char_length(note) <= 300),
  created_at timestamptz not null default now()
);
create index if not exists nomination_import_staging_batch_idx on public.nomination_import_staging (batch_id, row_number);

create table if not exists public.horse_nominations (
  id uuid primary key default gen_random_uuid(),
  horse_id uuid not null references public.owner_horses(id) on delete cascade,
  race_id uuid not null references public.nomination_races(id) on delete cascade,
  subject text not null default 'horse' check (subject in ('horse', 'expected_foal')),
  foal_year int check (foal_year is null or foal_year between 1980 and 2100),
  status text not null check (status in ('nominated', 'considering', 'late_nominated', 'supplemented', 'withdrawn', 'ineligible')),
  nominated_on date,
  note text not null default '' check (char_length(note) <= 500),
  created_by uuid references public.accounts(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_by uuid references public.accounts(id) on delete set null,
  updated_at timestamptz not null default now(),
  unique (horse_id, race_id, subject),
  check ((subject = 'horse' and foal_year is null) or (subject = 'expected_foal' and foal_year is not null))
);
create index if not exists horse_nominations_horse_idx on public.horse_nominations (horse_id, status);

create table if not exists public.horse_nomination_payments (
  id uuid primary key default gen_random_uuid(),
  nomination_id uuid not null references public.horse_nominations(id) on delete cascade,
  deadline_id uuid not null references public.nomination_deadlines(id) on delete cascade,
  status text not null default 'unpaid' check (status in ('unpaid', 'planned', 'mailed', 'paid', 'confirmed', 'not_applicable', 'unknown')),
  paid_on date,
  amount_cents int check (amount_cents is null or amount_cents >= 0),
  fee_cents int check (fee_cents is null or fee_cents >= 0),
  stayblz_fee_cents int check (stayblz_fee_cents is null or stayblz_fee_cents >= 0),
  method text check (method is null or method in ('card', 'ach', 'check', 'manual')),
  reference text not null default '' check (char_length(reference) <= 80),
  proof_document_id uuid,
  note text not null default '' check (char_length(note) <= 500),
  stripe_payment_intent_id text check (stripe_payment_intent_id is null or char_length(stripe_payment_intent_id) <= 80),
  stripe_charge_id text check (stripe_charge_id is null or char_length(stripe_charge_id) <= 80),
  marked_by uuid references public.accounts(id) on delete set null,
  marked_at timestamptz,
  updated_at timestamptz not null default now(),
  unique (nomination_id, deadline_id)
);

create table if not exists public.horse_nomination_changes (
  id uuid primary key default gen_random_uuid(),
  horse_id uuid not null references public.owner_horses(id) on delete cascade,
  race_id uuid not null references public.nomination_races(id) on delete cascade,
  deadline_id uuid references public.nomination_deadlines(id) on delete cascade,
  proposed_by uuid not null references public.accounts(id) on delete cascade,
  kind text not null check (kind in ('nomination', 'payment')),
  subject text not null default 'horse' check (subject in ('horse', 'expected_foal')),
  payload jsonb not null default '{}',
  status text not null default 'pending' check (status in ('pending', 'accepted', 'declined')),
  decided_by uuid references public.accounts(id) on delete set null,
  decided_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists horse_nomination_changes_horse_idx on public.horse_nomination_changes (horse_id, status, created_at desc);

create table if not exists public.nomination_reminder_prefs (
  account_id uuid primary key references public.accounts(id) on delete cascade,
  enabled boolean not null default true,
  days_before int[] not null default '{14,7,1}',
  remind_trainers boolean not null default false,
  timezone text not null default 'America/Denver' check (char_length(timezone) between 1 and 64),
  updated_at timestamptz not null default now(),
  check (days_before <@ array[1, 7, 14]::int[] and cardinality(days_before) <= 3)
);

-- One row per person, deadline, and offset, so the same reminder is not sent twice.
create table if not exists public.nomination_reminders_sent (
  account_id uuid not null references public.accounts(id) on delete cascade,
  horse_id uuid not null references public.owner_horses(id) on delete cascade,
  deadline_id uuid not null references public.nomination_deadlines(id) on delete cascade,
  step text not null check (step in ('d14', 'd7', 'd1')),
  sent_at timestamptz not null default now(),
  primary key (account_id, deadline_id, step)
);

-- Extra reminders a person sets themselves. At most five per deadline are enforced in the API.
create table if not exists public.nomination_reminders (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.accounts(id) on delete cascade,
  horse_id uuid not null references public.owner_horses(id) on delete cascade,
  deadline_id uuid not null references public.nomination_deadlines(id) on delete cascade,
  remind_at timestamptz not null,
  note text check (note is null or char_length(note) <= 200),
  sent_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists nomination_reminders_due_idx on public.nomination_reminders (remind_at) where sent_at is null;
create index if not exists nomination_reminders_user_idx on public.nomination_reminders (user_id, deadline_id);

-- Race-day events: trials, the final, a consolation, entry box, or a stakes day.
-- Members see a row only after it is published. Staged and verified stay with admins.
create table if not exists public.nomination_race_events (
  id uuid primary key default gen_random_uuid(),
  race_id uuid not null references public.nomination_races(id) on delete cascade,
  kind text not null check (kind in ('trial', 'final', 'consolation', 'stakes_day', 'entry_box')),
  event_date date,
  track text not null default '' check (char_length(track) <= 120),
  notes text not null default '' check (char_length(notes) <= 300),
  source_url text not null default '' check (source_url = '' or (char_length(source_url) <= 500 and source_url ~ '^https://')),
  source_label text not null default '' check (char_length(source_label) <= 120),
  last_verified_at timestamptz,
  verified_by uuid references public.accounts(id) on delete set null,
  status text not null default 'staged' check (status in ('staged', 'verified', 'published')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists nomination_race_events_race_idx on public.nomination_race_events (race_id, event_date);

-- One row per person, trial or final, and offset.
create table if not exists public.nomination_event_reminders_sent (
  account_id uuid not null references public.accounts(id) on delete cascade,
  event_id uuid not null references public.nomination_race_events(id) on delete cascade,
  step text not null check (step in ('d7', 'd1')),
  sent_at timestamptz not null default now(),
  primary key (account_id, event_id, step)
);

-- Official copies of nomination paperwork. Members only see rows for a published race.
create table if not exists public.nomination_documents (
  id uuid primary key default gen_random_uuid(),
  race_id uuid not null references public.nomination_races(id) on delete cascade,
  deadline_id uuid references public.nomination_deadlines(id) on delete set null,
  title text not null check (char_length(btrim(title)) between 1 and 120),
  kind text not null check (kind in ('nomination_form', 'conditions', 'payment_form')),
  storage_path text not null unique check (char_length(storage_path) <= 200),
  content_type text not null check (content_type in ('application/pdf', 'image/jpeg', 'image/png', 'image/webp', 'image/gif')),
  byte_size int not null check (byte_size > 0 and byte_size <= 20971520),
  source_url text not null default '' check (source_url = '' or (char_length(source_url) <= 500 and source_url ~ '^https://')),
  sha256 text not null check (sha256 ~ '^[a-f0-9]{64}$'),
  fetched_at timestamptz,
  verified_by uuid references public.accounts(id) on delete set null,
  verified_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists nomination_documents_race_idx on public.nomination_documents (race_id, created_at desc);

-- A horse's own copy: filled form, receipt, or check photo. Private to that horse's people.
create table if not exists public.nomination_owner_documents (
  id uuid primary key default gen_random_uuid(),
  horse_id uuid not null references public.owner_horses(id) on delete cascade,
  nomination_id uuid not null references public.horse_nominations(id) on delete cascade,
  race_id uuid not null references public.nomination_races(id) on delete cascade,
  deadline_id uuid references public.nomination_deadlines(id) on delete set null,
  title text not null check (char_length(btrim(title)) between 1 and 120),
  kind text not null check (kind in ('filled_form', 'receipt', 'check_photo')),
  storage_path text not null unique check (char_length(storage_path) <= 200),
  content_type text not null check (content_type in ('application/pdf', 'image/jpeg', 'image/png', 'image/webp', 'image/gif')),
  byte_size int not null check (byte_size > 0 and byte_size <= 20971520),
  sha256 text not null check (sha256 ~ '^[a-f0-9]{64}$'),
  uploaded_by uuid references public.accounts(id) on delete set null,
  created_at timestamptz not null default now()
);
create index if not exists nomination_owner_documents_nom_idx on public.nomination_owner_documents (nomination_id, created_at desc);

insert into public.notification_kinds (kind, category, legacy) values ('nomination', 'horses', false)
on conflict (kind) do update set category = excluded.category;

do $$
declare t text;
begin
  foreach t in array array[
    'nomination_regions', 'nomination_tracks', 'nomination_payees', 'nomination_races', 'nomination_race_regions',
    'nomination_deadlines', 'nomination_deadline_sources', 'nomination_change_log', 'nomination_corrections',
    'nomination_import_staging', 'horse_nominations', 'horse_nomination_payments', 'horse_nomination_changes',
    'nomination_reminder_prefs', 'nomination_reminders_sent', 'nomination_reminders',
    'nomination_race_events', 'nomination_event_reminders_sent',
    'nomination_documents', 'nomination_owner_documents'
  ] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
  end loop;
end $$;

do $$ begin
  if to_regclass('storage.buckets') is not null then
    insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
    values (
      'nomination-documents', 'nomination-documents', false, 20971520,
      array['application/pdf', 'image/jpeg', 'image/png', 'image/webp', 'image/gif']
    )
    on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;
  end if;
end $$;

notify pgrst, 'reload schema';
commit;
