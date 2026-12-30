begin;
drop table if exists public.apple_iap_entitlements;
drop table if exists public.apple_iap_transactions;
drop table if exists public.account_apple_links;
drop table if exists public.content_reports;
alter table public.community_posts drop column if exists hidden_at;
commit;
