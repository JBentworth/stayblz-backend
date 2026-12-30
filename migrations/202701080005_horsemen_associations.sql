-- Horsemen associations, announcements, dues, and group video calls.
-- NOT applied to production. Deploy does not apply this file.
-- Additive. Apply only with approval, after 202701080004_horsemen_hub.sql.
begin;

alter table public.horsemen_groups
  add column if not exists kind text not null default 'group',
  add column if not exists verified boolean not null default false,
  add column if not exists about text not null default '',
  add column if not exists contact_email text not null default '',
  add column if not exists contact_phone text not null default '',
  add column if not exists website text not null default '',
  add column if not exists dues_amount_cents integer,
  add column if not exists dues_interval text,
  add column if not exists call_code text;

alter table public.horsemen_groups drop constraint if exists horsemen_groups_kind_check;
alter table public.horsemen_groups add constraint horsemen_groups_kind_check check (kind in ('group', 'association'));
alter table public.horsemen_groups drop constraint if exists horsemen_groups_about_check;
alter table public.horsemen_groups add constraint horsemen_groups_about_check check (char_length(about) <= 2000);
alter table public.horsemen_groups drop constraint if exists horsemen_groups_contact_email_check;
alter table public.horsemen_groups add constraint horsemen_groups_contact_email_check check (char_length(contact_email) <= 160);
alter table public.horsemen_groups drop constraint if exists horsemen_groups_contact_phone_check;
alter table public.horsemen_groups add constraint horsemen_groups_contact_phone_check check (char_length(contact_phone) <= 40);
alter table public.horsemen_groups drop constraint if exists horsemen_groups_website_check;
alter table public.horsemen_groups add constraint horsemen_groups_website_check check (char_length(website) <= 200);
alter table public.horsemen_groups drop constraint if exists horsemen_groups_dues_amount_check;
alter table public.horsemen_groups add constraint horsemen_groups_dues_amount_check check (dues_amount_cents is null or dues_amount_cents between 0 and 10000000);
alter table public.horsemen_groups drop constraint if exists horsemen_groups_dues_interval_check;
alter table public.horsemen_groups add constraint horsemen_groups_dues_interval_check check (dues_interval is null or dues_interval in ('annual', 'monthly'));
alter table public.horsemen_groups drop constraint if exists horsemen_groups_call_code_check;
alter table public.horsemen_groups add constraint horsemen_groups_call_code_check check (call_code is null or call_code ~ '^[a-z]{4}-[a-z]{4}$');

alter table public.horsemen_group_posts
  add column if not exists kind text not null default 'note',
  add column if not exists pinned boolean not null default false;
alter table public.horsemen_group_posts drop constraint if exists horsemen_group_posts_kind_check;
alter table public.horsemen_group_posts add constraint horsemen_group_posts_kind_check check (kind in ('note', 'announcement'));

alter table public.horsemen_group_events
  add column if not exists call_code text;
alter table public.horsemen_group_events drop constraint if exists horsemen_group_events_call_code_check;
alter table public.horsemen_group_events add constraint horsemen_group_events_call_code_check check (call_code is null or call_code ~ '^[a-z]{4}-[a-z]{4}$');

create table if not exists public.horsemen_dues_payments (
  group_id uuid not null references public.horsemen_groups(id) on delete cascade,
  account_id uuid not null references public.accounts(id) on delete cascade,
  period text not null check (char_length(period) between 4 and 7),
  paid_at timestamptz not null default now(),
  method text not null default 'offline' check (method in ('offline')),
  note text not null default '' check (char_length(note) <= 200),
  recorded_by uuid not null references public.accounts(id) on delete cascade,
  primary key (group_id, account_id, period)
);

alter table public.horsemen_dues_payments enable row level security;
revoke all on public.horsemen_dues_payments from public, anon, authenticated;

insert into public.notification_kinds (kind, category, legacy)
values ('horsemen_announce', 'community', false)
on conflict (kind) do nothing;

commit;
