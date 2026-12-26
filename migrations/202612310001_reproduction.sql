-- Stayblz Reproduction & Foaling Management. Apply after 202612300006.
-- Barn staff only. Deploy does not apply this file.
-- RLS on, no browser grants, service role only (respects 202611090002_rls_guard.sql).
begin;

-- ---------- Mares ----------
create table if not exists public.repro_mares (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid not null references public.member_stables(id) on delete cascade,
  member_horse_id uuid not null references public.member_horses(id) on delete cascade,
  role text not null default 'broodmare'
    check (role in ('broodmare', 'donor', 'recip', 'both')),
  reproductive_status text not null default 'open'
    check (reproductive_status in (
      'open', 'in_heat', 'bred', 'flushed', 'transferred', 'in_foal',
      'foal_watch', 'foaled', 'resting', 'archived'
    )),
  recip_status text
    check (recip_status is null or recip_status in ('available', 'synced', 'assigned', 'pregnant', 'foaled')),
  recip_sync_date date,
  recip_notes text not null default '' check (char_length(recip_notes) <= 2000),
  notes text not null default '' check (char_length(notes) <= 4000),
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (stable_id, member_horse_id)
);
create index if not exists repro_mares_stable_status
  on public.repro_mares (stable_id, reproductive_status);
create index if not exists repro_mares_recip
  on public.repro_mares (stable_id, recip_status)
  where role in ('recip', 'both');

-- ---------- Cycles ----------
create table if not exists public.repro_cycles (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid not null references public.member_stables(id) on delete cascade,
  member_horse_id uuid not null references public.member_horses(id) on delete cascade,
  season_year integer not null check (season_year between 2000 and 2100),
  cycle_number integer not null default 1 check (cycle_number between 1 and 40),
  breeding_method text not null default 'cooled_ai'
    check (breeding_method in ('live_cover', 'cooled_ai', 'frozen_ai', 'embryo_transfer')),
  stallion_id uuid references public.stallions(id) on delete set null,
  stallion_name text not null default '' check (char_length(stallion_name) <= 120),
  stallion_farm text not null default '' check (char_length(stallion_farm) <= 120),
  stallion_contact text not null default '' check (char_length(stallion_contact) <= 200),
  breeding_dates date[] not null default '{}',
  induction_agent text not null default 'none'
    check (induction_agent in ('none', 'deslorelin', 'hcg', 'natural')),
  induction_at timestamptz,
  ovulation_at timestamptz,
  status text not null default 'active'
    check (status in ('active', 'bred', 'flushed', 'pregnant', 'open', 'reabsorbed', 'foaled', 'cancelled')),
  notes text not null default '' check (char_length(notes) <= 4000),
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists repro_cycles_mare
  on public.repro_cycles (stable_id, member_horse_id, season_year desc, cycle_number desc);
create index if not exists repro_cycles_status
  on public.repro_cycles (stable_id, status);

-- ---------- Embryo transfers ----------
create table if not exists public.repro_embryo_transfers (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid not null references public.member_stables(id) on delete cascade,
  donor_horse_id uuid not null references public.member_horses(id) on delete cascade,
  cycle_id uuid references public.repro_cycles(id) on delete set null,
  flush_date date,
  embryo_count integer check (embryo_count is null or embryo_count between 0 and 20),
  embryo_grade integer check (embryo_grade is null or embryo_grade between 1 and 4),
  embryo_stage text not null default '' check (char_length(embryo_stage) <= 80),
  embryo_size text not null default '' check (char_length(embryo_size) <= 40),
  transfer_type text not null default 'fresh'
    check (transfer_type in ('fresh', 'cooled_shipped', 'frozen')),
  transfer_date date,
  recip_horse_id uuid references public.member_horses(id) on delete set null,
  outcome text not null default 'pending'
    check (outcome in ('pending', 'transferred', 'pregnant', 'failed', 'open')),
  notes text not null default '' check (char_length(notes) <= 4000),
  billing_charge_id uuid references public.billing_charges(id) on delete set null,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists repro_et_stable
  on public.repro_embryo_transfers (stable_id, outcome, flush_date desc);
create index if not exists repro_et_donor
  on public.repro_embryo_transfers (donor_horse_id, flush_date desc);
create index if not exists repro_et_recip
  on public.repro_embryo_transfers (recip_horse_id)
  where recip_horse_id is not null;

-- ---------- Pregnancies (needed before reminders / shares FKs) ----------
create table if not exists public.repro_pregnancies (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid not null references public.member_stables(id) on delete cascade,
  carrying_horse_id uuid not null references public.member_horses(id) on delete cascade,
  donor_horse_id uuid references public.member_horses(id) on delete set null,
  stallion_id uuid references public.stallions(id) on delete set null,
  stallion_name text not null default '' check (char_length(stallion_name) <= 120),
  cycle_id uuid references public.repro_cycles(id) on delete set null,
  embryo_transfer_id uuid references public.repro_embryo_transfers(id) on delete set null,
  conception_date date not null,
  expected_foaling_date date not null,
  foal_watch_start_date date not null,
  status text not null default 'in_foal'
    check (status in ('in_foal', 'foal_watch', 'foaled', 'lost')),
  notes text not null default '' check (char_length(notes) <= 4000),
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists repro_pregnancies_stable
  on public.repro_pregnancies (stable_id, status, expected_foaling_date);
create index if not exists repro_pregnancies_mare
  on public.repro_pregnancies (carrying_horse_id, status);

-- ---------- Mare checks ----------
create table if not exists public.repro_mare_checks (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid not null references public.member_stables(id) on delete cascade,
  member_horse_id uuid not null references public.member_horses(id) on delete cascade,
  cycle_id uuid references public.repro_cycles(id) on delete set null,
  embryo_transfer_id uuid references public.repro_embryo_transfers(id) on delete set null,
  checked_at timestamptz not null default now(),
  checked_by uuid references auth.users(id) on delete set null,
  check_type text not null default 'ultrasound'
    check (check_type in (
      'palpation', 'ultrasound', 'pregnancy_check', 'pre_breeding',
      'post_ovulation', 'flush_check', 'foal_check'
    )),
  left_follicle_mm numeric(5, 1) check (left_follicle_mm is null or left_follicle_mm between 0 and 120),
  right_follicle_mm numeric(5, 1) check (right_follicle_mm is null or right_follicle_mm between 0 and 120),
  uterine_edema_grade integer check (uterine_edema_grade is null or uterine_edema_grade between 0 and 5),
  cervix_tone text not null default '' check (char_length(cervix_tone) <= 40),
  cl_present boolean,
  ovulation_detected boolean,
  pregnancy_status text not null default 'unknown'
    check (pregnancy_status in ('unknown', 'open', 'pregnant', 'twin', 'reabsorbed')),
  gestational_days integer check (gestational_days is null or gestational_days between 0 and 400),
  vesicle_size_mm numeric(6, 1) check (vesicle_size_mm is null or vesicle_size_mm between 0 and 200),
  heartbeat_detected boolean,
  treatment_given text not null default '' check (char_length(treatment_given) <= 400),
  notes text not null default '' check (char_length(notes) <= 4000),
  ai_analysis jsonb,
  billing_charge_id uuid references public.billing_charges(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists repro_checks_mare
  on public.repro_mare_checks (stable_id, member_horse_id, checked_at desc);
create index if not exists repro_checks_due
  on public.repro_mare_checks (stable_id, checked_at desc);

-- ---------- Ultrasound media ----------
create table if not exists public.repro_ultrasound_media (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid not null references public.member_stables(id) on delete cascade,
  check_id uuid not null references public.repro_mare_checks(id) on delete cascade,
  member_horse_id uuid not null references public.member_horses(id) on delete cascade,
  path text not null check (char_length(path) between 1 and 400),
  file_name text not null default 'ultrasound.jpg' check (char_length(file_name) <= 160),
  content_type text not null check (content_type in ('image/jpeg', 'image/png', 'image/webp')),
  size_bytes integer not null check (size_bytes between 1 and 10485760),
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);
create index if not exists repro_media_check
  on public.repro_ultrasound_media (check_id, created_at desc);

-- ---------- Reminders ----------
create table if not exists public.repro_reminders (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid not null references public.member_stables(id) on delete cascade,
  member_horse_id uuid not null references public.member_horses(id) on delete cascade,
  cycle_id uuid references public.repro_cycles(id) on delete set null,
  pregnancy_id uuid references public.repro_pregnancies(id) on delete set null,
  reminder_type text not null
    check (reminder_type in (
      'mare_check', 'deslorelin_window', 'breed_window', 'ovulation_check',
      'flush_day', 'preg_check_14', 'preg_check_25', 'preg_check_45',
      'foal_watch', 'custom'
    )),
  title text not null check (char_length(btrim(title)) between 1 and 160),
  due_at timestamptz not null,
  status text not null default 'pending'
    check (status in ('pending', 'sent', 'completed', 'dismissed')),
  notes text not null default '' check (char_length(notes) <= 2000),
  sent_at timestamptz,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists repro_reminders_due
  on public.repro_reminders (status, due_at)
  where status = 'pending';
create index if not exists repro_reminders_stable
  on public.repro_reminders (stable_id, status, due_at);

-- ---------- Foal watch ----------
create table if not exists public.repro_foal_watch_logs (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid not null references public.member_stables(id) on delete cascade,
  pregnancy_id uuid not null references public.repro_pregnancies(id) on delete cascade,
  checked_at timestamptz not null default now(),
  checked_by uuid references auth.users(id) on delete set null,
  udder_score integer check (udder_score is null or udder_score between 0 and 5),
  waxing boolean,
  milk_calcium_ppm integer check (milk_calcium_ppm is null or milk_calcium_ppm between 0 and 1000),
  milk_ph numeric(3, 1) check (milk_ph is null or milk_ph between 4 and 9),
  vulva_relaxation integer check (vulva_relaxation is null or vulva_relaxation between 0 and 5),
  tailhead_relaxation integer check (tailhead_relaxation is null or tailhead_relaxation between 0 and 5),
  temperature_f numeric(4, 1) check (temperature_f is null or temperature_f between 90 and 110),
  alert_level text not null default 'normal'
    check (alert_level in ('normal', 'watching', 'imminent')),
  notes text not null default '' check (char_length(notes) <= 2000),
  created_at timestamptz not null default now()
);
create index if not exists repro_watch_pregnancy
  on public.repro_foal_watch_logs (pregnancy_id, checked_at desc);

-- ---------- Foaling records ----------
create table if not exists public.repro_foaling_records (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid not null references public.member_stables(id) on delete cascade,
  pregnancy_id uuid not null unique references public.repro_pregnancies(id) on delete cascade,
  foaled_at timestamptz not null default now(),
  presentation text not null default '' check (char_length(presentation) <= 80),
  assistance_needed boolean not null default false,
  foal_sex text not null default ''
    check (foal_sex in ('', 'colt', 'filly')),
  foal_color text not null default '' check (char_length(foal_color) <= 40),
  foal_markings text not null default '' check (char_length(foal_markings) <= 400),
  birth_weight_lbs numeric(6, 1) check (birth_weight_lbs is null or birth_weight_lbs between 1 and 250),
  placenta_passed_at timestamptz,
  placenta_intact boolean,
  stood_at timestamptz,
  nursed_at timestamptz,
  igg_level numeric(7, 1) check (igg_level is null or igg_level between 0 and 4000),
  vet_notes text not null default '' check (char_length(vet_notes) <= 4000),
  billing_charge_id uuid references public.billing_charges(id) on delete set null,
  created_member_horse_id uuid references public.member_horses(id) on delete set null,
  created_owner_horse_id uuid references public.owner_horses(id) on delete set null,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists repro_foaling_stable
  on public.repro_foaling_records (stable_id, foaled_at desc);

-- ---------- Client shares (barn-only until staff creates a token) ----------
create table if not exists public.repro_client_shares (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid not null references public.member_stables(id) on delete cascade,
  member_horse_id uuid not null references public.member_horses(id) on delete cascade,
  billing_client_id uuid references public.billing_clients(id) on delete set null,
  share_token text not null unique check (char_length(share_token) between 24 and 80),
  report_type text not null
    check (report_type in ('update', 'pregnancy_report', 'foaling_report', 'mare_check')),
  title text not null default '' check (char_length(title) <= 160),
  custom_note text not null default '' check (char_length(custom_note) <= 4000),
  included_check_ids uuid[] not null default '{}',
  included_media_ids uuid[] not null default '{}',
  pregnancy_id uuid references public.repro_pregnancies(id) on delete set null,
  foaling_record_id uuid references public.repro_foaling_records(id) on delete set null,
  recipient_name text not null default '' check (char_length(recipient_name) <= 120),
  recipient_email text not null default '' check (char_length(recipient_email) <= 254),
  recipient_phone text not null default '' check (char_length(recipient_phone) <= 40),
  sent_via text not null default 'link'
    check (sent_via in ('link', 'email', 'sms', 'both')),
  sent_at timestamptz,
  expires_at timestamptz,
  revoked_at timestamptz,
  view_count integer not null default 0 check (view_count >= 0),
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);
create index if not exists repro_shares_stable
  on public.repro_client_shares (stable_id, created_at desc);
create index if not exists repro_shares_horse
  on public.repro_client_shares (stable_id, member_horse_id, created_at desc);

-- ---------- Frozen / ICSI embryo inventory ----------
create table if not exists public.repro_frozen_embryos (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid not null references public.member_stables(id) on delete cascade,
  ownership text not null default 'stable' check (ownership in ('stable', 'client')),
  billing_client_id uuid references public.billing_clients(id) on delete set null,
  client_name text check (client_name is null or char_length(client_name) <= 120),
  donor_horse_id uuid references public.member_horses(id) on delete set null,
  donor_mare_name text not null check (char_length(btrim(donor_mare_name)) between 1 and 120),
  stallion_id uuid references public.stallions(id) on delete set null,
  stallion_name text not null check (char_length(btrim(stallion_name)) between 1 and 120),
  origin text not null default 'icsi' check (origin in ('icsi', 'flushed_frozen', 'purchased')),
  grade text check (grade is null or grade in ('1', '2', '3', '4')),
  stage text check (stage is null or char_length(stage) <= 40),
  sex text not null default 'unknown' check (sex in ('unknown', 'colt', 'filly')),
  freeze_date date,
  lab_name text check (lab_name is null or char_length(lab_name) <= 120),
  storage_facility text check (storage_facility is null or char_length(storage_facility) <= 120),
  tank_name text check (tank_name is null or char_length(tank_name) <= 80),
  canister text check (canister is null or char_length(canister) <= 40),
  cane_code text check (cane_code is null or char_length(cane_code) <= 40),
  straw_id text check (straw_id is null or char_length(straw_id) <= 40),
  status text not null default 'in_storage'
    check (status in ('in_storage', 'shipped', 'thawed', 'transferred', 'sold', 'discarded')),
  embryo_transfer_id uuid references public.repro_embryo_transfers(id) on delete set null,
  acquisition_cost_cents integer check (acquisition_cost_cents is null or acquisition_cost_cents between 0 and 100000000),
  notes text check (notes is null or char_length(notes) <= 4000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists repro_frozen_stable_status
  on public.repro_frozen_embryos (stable_id, status, freeze_date desc);
create index if not exists repro_frozen_donor
  on public.repro_frozen_embryos (donor_horse_id)
  where donor_horse_id is not null;
create index if not exists repro_frozen_client
  on public.repro_frozen_embryos (billing_client_id)
  where billing_client_id is not null;

-- ---------- Notifications ----------
insert into public.notification_categories (key, label, description, sort, default_level, min_level, own_switches, audience)
values (
  'reproduction',
  'Reproduction',
  'Mare checks, breeding windows, pregnancy milestones, and foal watch for this barn.',
  55,
  'all',
  'off',
  false,
  'everyone'
)
on conflict (key) do update set
  label = excluded.label,
  description = excluded.description,
  sort = excluded.sort,
  default_level = excluded.default_level;

insert into public.notification_kinds (kind, category, legacy)
values ('reproduction', 'reproduction', false)
on conflict (kind) do update set category = excluded.category, legacy = excluded.legacy;

do $$ declare t text; begin
  foreach t in array array[
    'repro_mares', 'repro_cycles', 'repro_embryo_transfers', 'repro_pregnancies',
    'repro_mare_checks', 'repro_ultrasound_media', 'repro_reminders',
    'repro_foal_watch_logs', 'repro_foaling_records', 'repro_client_shares',
    'repro_frozen_embryos'
  ] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
  end loop;
end $$;

notify pgrst, 'reload schema';
commit;
