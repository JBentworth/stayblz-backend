-- Horse papers (2026-12-11, boss: "a way to integrate a horse's chip or identification ... it can be just a photo
-- on the horse's profile" and "a place to upload their Coggins, Health Cert and Papers").
-- One row per paper on a member's horse (My horses): microchip / ID, Coggins test, health certificate, registration
-- papers or anything else, with an optional number, issue and expiry dates, a short note and one file (photo or PDF).
-- Private to the horse's owners (lead + accepted co-owners): the API checks that on every read and write, and the
-- files are streamed by the API only (no public or signed links).
-- Like every Stayblz table: RLS on, no browser grants; only the API's service role reads and writes.

begin;

create table if not exists public.owner_horse_papers (
  id uuid primary key default gen_random_uuid(),
  horse_id uuid not null references public.owner_horses(id) on delete cascade,
  added_by uuid references public.accounts(id) on delete set null,
  kind text not null check (kind in ('microchip', 'coggins', 'health', 'registration', 'other')),
  label text not null default '' check (char_length(label) <= 80),
  number text not null default '' check (char_length(number) <= 40),
  issued_on date,
  expires_on date,
  notes text not null default '' check (char_length(notes) <= 500),
  -- The file (optional: a microchip number alone is enough). Path is made by the API, never by the browser.
  file_path text unique,
  file_name text not null default '' check (char_length(file_name) <= 120),
  file_type text check (file_type in ('image/jpeg', 'image/png', 'image/webp', 'application/pdf')),
  file_size int check (file_size > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint owner_horse_papers_dates check (expires_on is null or issued_on is null or expires_on >= issued_on),
  constraint owner_horse_papers_file check ((file_path is null) = (file_type is null) and (file_path is null) = (file_size is null))
);
create index if not exists owner_horse_papers_horse_idx on public.owner_horse_papers (horse_id, created_at);

alter table public.owner_horse_papers enable row level security;
revoke all on public.owner_horse_papers from public, anon, authenticated;
grant select, insert, update, delete on public.owner_horse_papers to service_role;

-- Without Cloudflare R2 the files go to the community-media bucket, which only took photos and videos: add PDF.
do $$
begin
  if to_regclass('storage.buckets') is not null then
    update storage.buckets
       set allowed_mime_types = array['image/jpeg', 'image/png', 'image/webp', 'image/gif',
                                      'video/mp4', 'video/webm', 'video/quicktime', 'application/pdf']
     where id = 'community-media';
  end if;
end $$;

notify pgrst, 'reload schema';
commit;
