-- Drops the Horsemen's Hub tables and restores the 30-person chat cap.
-- Apply only after this API is no longer deployed, and only with approval.
-- Fails if any personal chat still has more than 30 people.
begin;

drop function if exists public.horsemen_chat_leave(uuid, uuid, text);
drop function if exists public.horsemen_chat_join(uuid, uuid, text);

drop table if exists public.horsemen_group_poll_votes;
drop table if exists public.horsemen_group_poll_options;
drop table if exists public.horsemen_group_polls;
drop table if exists public.horsemen_group_events;
drop table if exists public.horsemen_group_posts;
drop table if exists public.horsemen_group_members;
drop table if exists public.horsemen_horse_listings;
drop table if exists public.horsemen_groups;

drop function if exists public.horsemen_chat_limit(uuid);

create or replace function public.chat_add_members(p_kind text, p_user uuid, p_stable uuid, p_conversation uuid, p_display text, p_ids uuid[]) returns integer
language plpgsql security definer set search_path = '' as $$
declare
  c jsonb := public.chat_get(p_kind, p_user, p_stable, p_conversation);
  ids uuid[];
  added text[];
begin
  if c is null then raise exception 'not_found'; end if;
  if c ->> 'kind' <> 'group' then raise exception 'not_group'; end if;
  if coalesce(c -> 'requested_ids', '[]') ? p_user::text then raise exception 'request_pending'; end if;
  select coalesce(array_agg(distinct v), '{}') into ids from unnest(coalesce(p_ids, '{}')) v
  where not (c -> 'member_ids') ? v::text;
  if cardinality(ids) = 0 then return 0; end if;
  if jsonb_array_length(c -> 'member_ids') + cardinality(ids) > 30 then raise exception 'conversation_full'; end if;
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
    if cardinality(conversation.member_ids) >= 30 then raise exception 'conversation_full'; end if;
    update public.personal_conversations
      set member_ids = array_append(member_ids, p_user),
          member_names = member_names || jsonb_build_object(p_user::text, p_display)
      where id = conversation.id;
  end if;
  update public.personal_invitations set accepted_at = now() where id = invitation.id;
  return conversation.id;
end $$;

alter table public.personal_conversations drop constraint if exists personal_conversations_member_ids_check;
alter table public.personal_conversations
  add constraint personal_conversations_member_ids_check
  check (cardinality(member_ids) between 1 and 30);

revoke all on function public.chat_add_members(text, uuid, uuid, uuid, text, uuid[]) from public, anon, authenticated;
revoke all on function public.accept_personal_invitation(uuid, text, text, text) from public, anon, authenticated;
grant execute on function public.chat_add_members(text, uuid, uuid, uuid, text, uuid[]) to service_role;
grant execute on function public.accept_personal_invitation(uuid, text, text, text) to service_role;

notify pgrst, 'reload schema';
commit;
