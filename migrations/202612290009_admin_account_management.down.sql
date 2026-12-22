begin;

drop function if exists public.admin_forget_deleted_account(uuid);
drop function if exists public.admin_prepare_account_delete(uuid, uuid);

create or replace function public.set_account_status(p_actor uuid, p_subject uuid, p_status text, p_reason text)
returns public.accounts
language plpgsql security definer set search_path = '' as $$
declare actor public.accounts; subject public.accounts; result public.accounts;
begin
  select * into actor from public.accounts where id = p_actor for share;
  if not found or actor.platform_role <> 'superadmin' or actor.status <> 'active' then raise exception 'not_allowed'; end if;
  if p_status not in ('active', 'suspended') or length(coalesce(p_reason, '')) > 300 then raise exception 'invalid_status'; end if;
  select * into subject from public.accounts where id = p_subject for update;
  if not found then raise exception 'unknown_account'; end if;
  if subject.id = actor.id or subject.platform_role = 'superadmin' then raise exception 'not_allowed'; end if;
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
  foreign key (confirmed_by) references public.accounts(id);

revoke all on function public.set_account_status(uuid, uuid, text, text)
  from public, anon, authenticated, service_role;
grant execute on function public.set_account_status(uuid, uuid, text, text) to service_role;

notify pgrst, 'reload schema';
commit;
