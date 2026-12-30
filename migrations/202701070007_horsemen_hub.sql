-- Horsemen's Hub and Horsemen's Groups.
-- NOT applied to production. Deploy does not apply this file. Apply only with Jason's approval
-- through Actions -> "Apply horsemen hub migration".
-- Additive: new tables, plus a higher member cap only for chats linked to a horsemen group.
-- Ordinary Stayblz group chats stay at 30 people.
-- RLS on, no browser grants, service role only.
begin;

create table if not exists public.horsemen_groups (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(btrim(name)) between 1 and 80),
  description text not null default '' check (char_length(description) <= 800),
  visibility text not null default 'public' check (visibility in ('public', 'private')),
  region text not null default '' check (char_length(region) <= 80),
  track text not null default '' check (char_length(track) <= 80),
  discipline text not null default '' check (char_length(discipline) <= 40),
  interest text not null default '' check (char_length(interest) <= 40),
  conversation_id uuid not null unique references public.personal_conversations(id) on delete cascade,
  created_by uuid not null references public.accounts(id) on delete cascade,
  member_count integer not null default 1 check (member_count >= 0),
  last_activity_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.horsemen_group_members (
  group_id uuid not null references public.horsemen_groups(id) on delete cascade,
  account_id uuid not null references public.accounts(id) on delete cascade,
  role text not null default 'member' check (role in ('owner', 'admin', 'member')),
  status text not null default 'active' check (status in ('active', 'pending')),
  joined_at timestamptz not null default now(),
  primary key (group_id, account_id)
);

create table if not exists public.horsemen_group_posts (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.horsemen_groups(id) on delete cascade,
  author_id uuid not null references public.accounts(id) on delete cascade,
  body text not null check (char_length(btrim(body)) between 1 and 2000),
  created_at timestamptz not null default now()
);

create table if not exists public.horsemen_group_events (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.horsemen_groups(id) on delete cascade,
  title text not null check (char_length(btrim(title)) between 1 and 120),
  starts_at timestamptz not null,
  location text not null default '' check (char_length(location) <= 160),
  notes text not null default '' check (char_length(notes) <= 800),
  created_by uuid not null references public.accounts(id) on delete cascade,
  created_at timestamptz not null default now()
);

create table if not exists public.horsemen_group_polls (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.horsemen_groups(id) on delete cascade,
  question text not null check (char_length(btrim(question)) between 1 and 200),
  created_by uuid not null references public.accounts(id) on delete cascade,
  closed_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists public.horsemen_group_poll_options (
  id uuid primary key default gen_random_uuid(),
  poll_id uuid not null references public.horsemen_group_polls(id) on delete cascade,
  label text not null check (char_length(btrim(label)) between 1 and 80),
  position integer not null default 0
);

create table if not exists public.horsemen_group_poll_votes (
  poll_id uuid not null references public.horsemen_group_polls(id) on delete cascade,
  option_id uuid not null references public.horsemen_group_poll_options(id) on delete cascade,
  account_id uuid not null references public.accounts(id) on delete cascade,
  voted_at timestamptz not null default now(),
  primary key (poll_id, account_id)
);

create table if not exists public.horsemen_horse_listings (
  horse_id uuid primary key references public.owner_horses(id) on delete cascade,
  owner_id uuid not null references public.accounts(id) on delete cascade,
  region text not null default '' check (char_length(region) <= 80),
  track text not null default '' check (char_length(track) <= 80),
  condition text not null default '' check (char_length(condition) <= 40),
  readiness text not null default 'in_training' check (readiness in ('race_ready', 'thirty_days', 'layoff', 'in_training')),
  surface text not null default '' check (surface in ('', 'dirt', 'turf', 'synthetic')),
  distance text not null default '' check (distance in ('', 'sprint', 'route')),
  claiming_price text not null default '' check (char_length(claiming_price) <= 40),
  updated_at timestamptz not null default now()
);

create index if not exists horsemen_groups_discover_idx
  on public.horsemen_groups (visibility, last_activity_at desc);
create index if not exists horsemen_groups_region_idx
  on public.horsemen_groups (region, discipline, interest);
create index if not exists horsemen_group_members_account_idx
  on public.horsemen_group_members (account_id, status);
create index if not exists horsemen_group_posts_group_idx
  on public.horsemen_group_posts (group_id, created_at desc);
create index if not exists horsemen_group_events_group_idx
  on public.horsemen_group_events (group_id, starts_at);
create index if not exists horsemen_horse_listings_region_idx
  on public.horsemen_horse_listings (region, readiness);

alter table public.horsemen_groups enable row level security;
alter table public.horsemen_group_members enable row level security;
alter table public.horsemen_group_posts enable row level security;
alter table public.horsemen_group_events enable row level security;
alter table public.horsemen_group_polls enable row level security;
alter table public.horsemen_group_poll_options enable row level security;
alter table public.horsemen_group_poll_votes enable row level security;
alter table public.horsemen_horse_listings enable row level security;

revoke all on public.horsemen_groups from public, anon, authenticated;
revoke all on public.horsemen_group_members from public, anon, authenticated;
revoke all on public.horsemen_group_posts from public, anon, authenticated;
revoke all on public.horsemen_group_events from public, anon, authenticated;
revoke all on public.horsemen_group_polls from public, anon, authenticated;
revoke all on public.horsemen_group_poll_options from public, anon, authenticated;
revoke all on public.horsemen_group_poll_votes from public, anon, authenticated;
revoke all on public.horsemen_horse_listings from public, anon, authenticated;

grant select, insert, update, delete on public.horsemen_groups to service_role;
grant select, insert, update, delete on public.horsemen_group_members to service_role;
grant select, insert, update, delete on public.horsemen_group_posts to service_role;
grant select, insert, update, delete on public.horsemen_group_events to service_role;
grant select, insert, update, delete on public.horsemen_group_polls to service_role;
grant select, insert, update, delete on public.horsemen_group_poll_options to service_role;
grant select, insert, update, delete on public.horsemen_group_poll_votes to service_role;
grant select, insert, update, delete on public.horsemen_horse_listings to service_role;

-- Ordinary chats stay at 30. A chat linked to a horsemen group can hold 500.
do $$
declare r record;
begin
  for r in
    select conname from pg_constraint
    where conrelid = 'public.personal_conversations'::regclass
      and contype = 'c'
      and pg_get_constraintdef(oid) ilike '%cardinality(member_ids)%'
  loop
    execute format('alter table public.personal_conversations drop constraint %I', r.conname);
  end loop;
end $$;

alter table public.personal_conversations
  add constraint personal_conversations_member_ids_check
  check (cardinality(member_ids) between 1 and 500);

create or replace function public.horsemen_chat_limit(p_conversation uuid) returns integer
language sql stable set search_path = '' as $$
  select case
    when exists (select 1 from public.horsemen_groups g where g.conversation_id = p_conversation) then 500
    else 30
  end
$$;

create or replace function public.chat_add_members(p_kind text, p_user uuid, p_stable uuid, p_conversation uuid, p_display text, p_ids uuid[]) returns integer
language plpgsql security definer set search_path = '' as $$
declare
  c jsonb := public.chat_get(p_kind, p_user, p_stable, p_conversation);
  ids uuid[];
  added text[];
  cap integer;
begin
  if c is null then raise exception 'not_found'; end if;
  if c ->> 'kind' <> 'group' then raise exception 'not_group'; end if;
  if coalesce(c -> 'requested_ids', '[]') ? p_user::text then raise exception 'request_pending'; end if;
  select coalesce(array_agg(distinct v), '{}') into ids from unnest(coalesce(p_ids, '{}')) v
  where not (c -> 'member_ids') ? v::text;
  if cardinality(ids) = 0 then return 0; end if;
  cap := case when p_kind = 'personal' then public.horsemen_chat_limit(p_conversation) else 30 end;
  if jsonb_array_length(c -> 'member_ids') + cardinality(ids) > cap then raise exception 'conversation_full'; end if;
  if p_kind = 'personal' then
    if exists (select 1 from unnest(ids) v where not exists (select 1 from public.accounts a where a.id = v and a.status = 'active')
               or public.chat_blocked_between(p_user, v)) then
      raise exception 'invalid_participants';
    end if;
    update public.personal_conversations set member_ids = member_ids || ids,
      member_names = member_names || (select jsonb_object_agg(v::text, public.chat_display_name(v)) from unnest(ids) v)
    where id = p_conversation;
    select array_agg(public.chat_display_name(v)) into added from unnest(ids) v;
  else
    if exists (select 1 from unnest(ids) v where not exists (
                 select 1 from public.stable_memberships s where s.stable_id = p_stable and s.user_id = v)) then
      raise exception 'invalid_participants';
    end if;
    update public.member_conversations set member_ids = member_ids || ids where id = p_conversation;
    select array_agg(s.display_name) into added from public.stable_memberships s where s.stable_id = p_stable and s.user_id = any (ids);
  end if;
  perform public.chat_system_line(p_kind, p_conversation, p_user, p_display, p_display || ' added ' || array_to_string(added, ', '));
  return cardinality(ids);
end $$;

create or replace function public.accept_personal_invitation(p_user uuid, p_email text, p_display text, p_hash text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare invitation public.personal_invitations; conversation public.personal_conversations;
begin
  select * into invitation from public.personal_invitations where token_hash = p_hash for update;
  if not found or invitation.accepted_at is not null or invitation.expires_at <= now() or lower(invitation.email) <> lower(p_email) then
    raise exception 'invalid_invitation';
  end if;
  select * into conversation from public.personal_conversations where id = invitation.conversation_id for update;
  if not found or conversation.created_by <> invitation.invited_by then raise exception 'invalid_invitation'; end if;
  if not (p_user = any (conversation.member_ids)) then
    if cardinality(conversation.member_ids) >= public.horsemen_chat_limit(conversation.id) then
      raise exception 'conversation_full';
    end if;
    update public.personal_conversations
      set member_ids = array_append(member_ids, p_user),
          member_names = member_names || jsonb_build_object(p_user::text, p_display)
      where id = conversation.id;
  end if;
  update public.personal_invitations set accepted_at = now() where id = invitation.id;
  return conversation.id;
end $$;

-- Join or leave the linked chat without going through the 30-person adder path.
create or replace function public.horsemen_chat_join(p_conversation uuid, p_user uuid, p_display text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare conversation public.personal_conversations;
begin
  select * into conversation from public.personal_conversations where id = p_conversation for update;
  if not found then raise exception 'not_found'; end if;
  if p_user = any (conversation.member_ids) then return true; end if;
  if cardinality(conversation.member_ids) >= public.horsemen_chat_limit(p_conversation) then
    raise exception 'conversation_full';
  end if;
  update public.personal_conversations
    set member_ids = array_append(member_ids, p_user),
        member_names = member_names || jsonb_build_object(p_user::text, p_display)
    where id = p_conversation;
  perform public.chat_system_line('personal', p_conversation, p_user, p_display, p_display || ' joined the group');
  return true;
end $$;

create or replace function public.horsemen_chat_leave(p_conversation uuid, p_user uuid, p_display text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare conversation public.personal_conversations;
begin
  select * into conversation from public.personal_conversations where id = p_conversation for update;
  if not found then return true; end if;
  if not (p_user = any (conversation.member_ids)) then return true; end if;
  if cardinality(conversation.member_ids) <= 1 then
    delete from public.personal_conversations where id = p_conversation;
    return true;
  end if;
  update public.personal_conversations
    set member_ids = array_remove(member_ids, p_user),
        member_names = member_names - p_user::text
    where id = p_conversation;
  perform public.chat_system_line('personal', p_conversation, p_user, p_display, p_display || ' left the group');
  return true;
end $$;

revoke all on function public.horsemen_chat_limit(uuid) from public, anon, authenticated;
revoke all on function public.horsemen_chat_join(uuid, uuid, text) from public, anon, authenticated;
revoke all on function public.horsemen_chat_leave(uuid, uuid, text) from public, anon, authenticated;
revoke all on function public.chat_add_members(text, uuid, uuid, uuid, text, uuid[]) from public, anon, authenticated;
revoke all on function public.accept_personal_invitation(uuid, text, text, text) from public, anon, authenticated;
grant execute on function public.horsemen_chat_limit(uuid) to service_role;
grant execute on function public.horsemen_chat_join(uuid, uuid, text) to service_role;
grant execute on function public.horsemen_chat_leave(uuid, uuid, text) to service_role;
grant execute on function public.chat_add_members(text, uuid, uuid, uuid, text, uuid[]) to service_role;
grant execute on function public.accept_personal_invitation(uuid, text, text, text) to service_role;

notify pgrst, 'reload schema';
commit;
