-- App Store and Google Play: account deletion, content reports, and native push tokens.
-- Apply after 202612140002_catalog_page_purchases.sql. The browser never touches these tables.
begin;

create table if not exists public.content_reports (
  id uuid primary key default gen_random_uuid(),
  reporter_id uuid not null references public.accounts(id) on delete cascade,
  target_type text not null check (target_type in ('post', 'profile', 'message', 'listing')),
  target_id uuid not null,
  reason text not null check (reason in ('spam', 'harassment', 'scam', 'inappropriate', 'other')),
  note text not null default '' check (char_length(note) <= 500),
  status text not null default 'open' check (status in ('open', 'resolved')),
  resolved_by uuid references public.accounts(id),
  resolved_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists content_reports_open on public.content_reports (created_at desc) where status = 'open';

create table if not exists public.native_push_tokens (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.accounts(id) on delete cascade,
  token text not null check (char_length(token) between 16 and 4096),
  platform text not null check (platform in ('ios', 'android')),
  created_at timestamptz not null default now(),
  unique (token)
);
create index if not exists native_push_tokens_user on public.native_push_tokens (user_id);

alter table public.content_reports enable row level security;
alter table public.native_push_tokens enable row level security;
revoke all on public.content_reports, public.native_push_tokens from public, anon, authenticated;
grant select, insert, update, delete on public.content_reports, public.native_push_tokens to service_role;

-- The person closes their own account. The row stays so horses, bills, and other people's
-- records keep their history. The name on those records becomes "Deleted user".
create or replace function public.delete_my_account(p_user uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if p_user is null or not exists (select 1 from public.accounts where id = p_user and status = 'active') then
    raise exception 'not_allowed';
  end if;
  update public.personal_messages set sender = 'Deleted user', body = 'Deleted user' where sender_id = p_user;
  update public.member_messages set sender = 'Deleted user', body = 'Deleted user' where sender_id = p_user;
  update public.personal_conversations
    set member_names = member_names || jsonb_build_object(p_user::text, 'Deleted user'),
        last_message = case when last_sender_id = p_user then 'Deleted user' else last_message end
    where member_ids @> array[p_user];
  update public.marketplace_listings set seller_name = 'Deleted user' where seller_id = p_user;
  update public.stable_memberships set display_name = 'Deleted user' where user_id = p_user;
  update public.community_profiles set headline = '' where user_id = p_user;
  delete from public.push_subscriptions where user_id = p_user;
  delete from public.native_push_tokens where user_id = p_user;
  update public.accounts set
    email = '',
    first_name = 'Deleted',
    last_name = 'user',
    country = '',
    racing_role = '',
    community_roles = '{}',
    organisation = '',
    city = '',
    bio = '',
    marketing_opt_in = false,
    acting_role = null,
    status = 'closed',
    status_reason = '',
    updated_at = now()
  where id = p_user;
  insert into public.account_events (account_id, actor_id, event, detail)
  values (p_user, p_user, 'account.deleted', '{}'::jsonb);
end $$;

revoke all on function public.delete_my_account(uuid) from public, anon, authenticated;
grant execute on function public.delete_my_account(uuid) to service_role;

notify pgrst, 'reload schema';
commit;
