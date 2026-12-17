-- Admin photo overrides for nomination hub tracks. Additive. Not applied by this file.
begin;

create table if not exists public.nomination_track_photo_overrides (
  track_id text primary key check (track_id ~ '^[a-z0-9-]{2,80}$'),
  storage_path text not null check (char_length(storage_path) between 8 and 200),
  content_type text not null check (content_type in ('image/jpeg', 'image/png', 'image/webp')),
  credit text check (credit is null or char_length(btrim(credit)) between 1 and 160),
  credit_url text check (credit_url is null or (char_length(credit_url) <= 500 and credit_url ~ '^https://')),
  uploaded_by text check (uploaded_by is null or char_length(uploaded_by) <= 80),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.nomination_track_photo_overrides enable row level security;
revoke all on public.nomination_track_photo_overrides from public, anon, authenticated;
grant select, insert, update, delete on public.nomination_track_photo_overrides to service_role;

notify pgrst, 'reload schema';
commit;
