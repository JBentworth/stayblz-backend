-- Horse-level registration photos and owner-confirmed markings.
-- Apply after 202612120007_stallion_breeding_reports.sql.
-- The four angles are stored once per horse and shared by every filing.
-- Not applied until Jason approves it.
begin;

create table if not exists public.horse_registration_photos (
  id uuid primary key default gen_random_uuid(),
  horse_id uuid not null references public.owner_horses(id) on delete cascade,
  angle text not null check (angle in ('front', 'rear', 'left', 'right', 'three_quarter')),
  path text not null unique,
  file_name text not null,
  content_type text not null,
  size_bytes int not null check (size_bytes > 0 and size_bytes <= 10485760),
  check_ok boolean,
  check_issues text[] not null default '{}',
  check_skipped boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (horse_id, angle)
);

create table if not exists public.horse_registration_markings (
  horse_id uuid primary key references public.owner_horses(id) on delete cascade,
  status text not null check (status in ('needs_owner_confirmation', 'confirmed')),
  face text[] not null default '{}' check (face <@ array['star', 'strip', 'blaze', 'snip']::text[]),
  left_fore text not null default 'none' check (left_fore in ('none', 'coronet', 'pastern', 'sock', 'stocking')),
  right_fore text not null default 'none' check (right_fore in ('none', 'coronet', 'pastern', 'sock', 'stocking')),
  left_hind text not null default 'none' check (left_hind in ('none', 'coronet', 'pastern', 'sock', 'stocking')),
  right_hind text not null default 'none' check (right_hind in ('none', 'coronet', 'pastern', 'sock', 'stocking')),
  description text not null default '' check (char_length(description) <= 500),
  svg text not null default '',
  source text not null default 'manual' check (source in ('vision', 'manual')),
  updated_by uuid references public.accounts(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.horse_registration_photos enable row level security;
alter table public.horse_registration_markings enable row level security;
revoke all on public.horse_registration_photos, public.horse_registration_markings from public, anon, authenticated;
grant select, insert, update, delete on public.horse_registration_photos, public.horse_registration_markings to service_role;

notify pgrst, 'reload schema';
commit;
