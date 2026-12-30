-- Removes association, announcement, dues, and call columns. Apply only with approval.
begin;

delete from public.notification_kinds where kind = 'horsemen_announce';
drop table if exists public.horsemen_dues_payments;

alter table public.horsemen_group_events drop constraint if exists horsemen_group_events_call_code_check;
alter table public.horsemen_group_events drop column if exists call_code;

alter table public.horsemen_group_posts drop constraint if exists horsemen_group_posts_kind_check;
alter table public.horsemen_group_posts drop column if exists pinned;
alter table public.horsemen_group_posts drop column if exists kind;

alter table public.horsemen_groups drop constraint if exists horsemen_groups_call_code_check;
alter table public.horsemen_groups drop constraint if exists horsemen_groups_dues_interval_check;
alter table public.horsemen_groups drop constraint if exists horsemen_groups_dues_amount_check;
alter table public.horsemen_groups drop constraint if exists horsemen_groups_website_check;
alter table public.horsemen_groups drop constraint if exists horsemen_groups_contact_phone_check;
alter table public.horsemen_groups drop constraint if exists horsemen_groups_contact_email_check;
alter table public.horsemen_groups drop constraint if exists horsemen_groups_about_check;
alter table public.horsemen_groups drop constraint if exists horsemen_groups_kind_check;
alter table public.horsemen_groups drop column if exists call_code;
alter table public.horsemen_groups drop column if exists dues_interval;
alter table public.horsemen_groups drop column if exists dues_amount_cents;
alter table public.horsemen_groups drop column if exists website;
alter table public.horsemen_groups drop column if exists contact_phone;
alter table public.horsemen_groups drop column if exists contact_email;
alter table public.horsemen_groups drop column if exists about;
alter table public.horsemen_groups drop column if exists verified;
alter table public.horsemen_groups drop column if exists kind;

commit;
