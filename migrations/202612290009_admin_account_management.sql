-- Admin and superadmin account search, suspend/restore, and permanent delete.
-- Additive. Not applied by deploy. Safe to re-run.
--
-- set_account_status previously required a superadmin actor. Admins can now
-- suspend or restore a member. Nobody can change their own account or a
-- superadmin. An admin cannot change another admin.
--
-- auction_hip_suggestions.confirmed_by was the only accounts foreign key with
-- no ON DELETE action, so deleting that account failed. It now sets null.

begin;

create or replace function public.set_account_status(p_actor uuid, p_subject uuid, p_status text, p_reason text)
returns public.accounts
language plpgsql security definer set search_path = '' as $$
declare actor public.accounts; subject public.accounts; result public.accounts;
begin
  select * into actor from public.accounts where id = p_actor for share;
  if not found or actor.platform_role not in ('admin', 'superadmin') or actor.status <> 'active' then
    raise exception 'not_allowed';
  end if;
  if p_status not in ('active', 'suspended') or length(coalesce(p_reason, '')) > 300 then
    raise exception 'invalid_status';
  end if;
  select * into subject from public.accounts where id = p_subject for update;
  if not found then raise exception 'unknown_account'; end if;
  if subject.id = actor.id or subject.platform_role = 'superadmin' then raise exception 'not_allowed'; end if;
  if actor.platform_role <> 'superadmin' and subject.platform_role = 'admin' then raise exception 'not_allowed'; end if;
  update public.accounts set status = p_status,
    status_reason = case when p_status = 'active' then '' else btrim(coalesce(p_reason, '')) end,
    acting_role = null, updated_at = now()
  where id = p_subject returning * into result;
  insert into public.account_events (account_id, actor_id, event, detail)
  values (p_subject, p_actor, 'account.status_changed',
    jsonb_build_object('from', subject.status, 'to', p_status, 'reason', left(btrim(coalesce(p_reason, '')), 300)));
  return result;
end $$;

alter table public.auction_hip_suggestions
  drop constraint if exists auction_hip_suggestions_confirmed_by_fkey;
alter table public.auction_hip_suggestions
  add constraint auction_hip_suggestions_confirmed_by_fkey
  foreign key (confirmed_by) references public.accounts(id) on delete set null;

-- Clears references that would block deleting the sign-in identity or the accounts row.
-- The API still checks the same safety guards before calling this.
create or replace function public.admin_prepare_account_delete(p_actor uuid, p_subject uuid)
returns public.accounts
language plpgsql security definer set search_path = '' as $$
declare actor public.accounts; subject public.accounts;
begin
  select * into actor from public.accounts where id = p_actor for share;
  if not found or actor.platform_role not in ('admin', 'superadmin') or actor.status <> 'active' then
    raise exception 'not_allowed';
  end if;
  select * into subject from public.accounts where id = p_subject for update;
  if not found then raise exception 'unknown_account'; end if;
  if subject.id = actor.id or subject.platform_role = 'superadmin' then raise exception 'not_allowed'; end if;
  if actor.platform_role <> 'superadmin' and subject.platform_role = 'admin' then raise exception 'not_allowed'; end if;

  update public.auction_hip_suggestions set confirmed_by = null where confirmed_by = p_subject;

  -- Older workspace tables reference auth.users with no ON DELETE action.
  delete from public.member_messages where sender_id = p_subject;
  delete from public.member_posts where author_id = p_subject;
  delete from public.member_conversations where created_by = p_subject;
  delete from public.member_horses where created_by = p_subject;
  delete from public.stable_invitations where invited_by = p_subject;
  delete from public.stable_memberships where user_id = p_subject;
  delete from public.member_stables where owner_id = p_subject;
  delete from public.member_watchlist where user_id = p_subject;
  delete from public.racing_notes where user_id = p_subject;
  delete from public.racing_preferences where user_id = p_subject;
  delete from public.personal_messages where sender_id = p_subject;
  delete from public.personal_invitations where invited_by = p_subject;
  delete from public.personal_conversations where created_by = p_subject;

  return subject;
end $$;

-- Removes a leftover accounts row after the sign-in identity is already gone.
create or replace function public.admin_forget_deleted_account(p_id uuid)
returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  if exists (select 1 from auth.users where id = p_id) then
    return false;
  end if;
  update public.auction_hip_suggestions set confirmed_by = null where confirmed_by = p_id;
  delete from public.accounts where id = p_id;
  return not exists (select 1 from public.accounts where id = p_id);
end $$;

revoke all on function public.set_account_status(uuid, uuid, text, text),
  public.admin_prepare_account_delete(uuid, uuid),
  public.admin_forget_deleted_account(uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.set_account_status(uuid, uuid, text, text),
  public.admin_prepare_account_delete(uuid, uuid),
  public.admin_forget_deleted_account(uuid)
  to service_role;

notify pgrst, 'reload schema';
commit;
