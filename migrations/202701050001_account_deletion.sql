-- Signed-in account deletion (App Store 5.1.1(v) / Google Play).
-- Additive. Not applied by deploy. Safe to re-run.
--
-- The accounts row stays so horses, barns, bills, and other people's records keep
-- their history. Personal fields are cleared and status becomes closed. The
-- service role still cannot write accounts directly; this checked function is
-- the only self-service close path.
--
-- Apply with Actions → "Apply account deletion migration". Until it is applied,
-- the deletion routes answer 503 schema_pending.

begin;

create or replace function public.close_own_account(p_user uuid)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  subject public.accounts;
  barn record;
  successor uuid;
  handed boolean;
  horse record;
  next_owner uuid;
  transferred_stables jsonb := '[]'::jsonb;
  transferred_horses jsonb := '[]'::jsonb;
  kept_horses jsonb := '[]'::jsonb;
  other_members integer;
  has_care boolean;
  has_coowners boolean;
begin
  if p_user is null then
    raise exception 'not_allowed';
  end if;

  select * into subject from public.accounts where id = p_user for update;
  if not found then
    raise exception 'unknown_account';
  end if;
  if subject.status = 'closed' then
    return jsonb_build_object('alreadyClosed', true, 'accountId', p_user);
  end if;
  if subject.status <> 'active' then
    raise exception 'not_allowed';
  end if;
  if subject.platform_role = 'superadmin' then
    raise exception 'not_allowed';
  end if;

  -- Shared barns: hand ownership to the longest-standing remaining manager, then member.
  if to_regclass('public.member_stables') is not null then
    for barn in
      select s.id, s.name
      from public.member_stables s
      where s.owner_id = p_user
      for update
    loop
      select count(*) into other_members
      from public.stable_memberships m
      join public.accounts a on a.id = m.user_id
      where m.stable_id = barn.id and m.user_id <> p_user and a.status = 'active';

      if other_members > 0 then
        handed := false;
        for successor in
          select m.user_id
          from public.stable_memberships m
          join public.accounts a on a.id = m.user_id
          where m.stable_id = barn.id
            and m.user_id <> p_user
            and a.status = 'active'
            and (select count(*) from public.member_stables owned where owned.owner_id = m.user_id) < 10
          order by case m.role when 'owner' then 0 when 'manager' then 1 else 2 end,
                   m.user_id
        loop
          begin
            perform public.transfer_member_stable(p_user, barn.id, successor);
            transferred_stables := transferred_stables || jsonb_build_array(
              jsonb_build_object('stableId', barn.id, 'name', barn.name, 'newOwnerId', successor)
            );
            handed := true;
            exit;
          exception
            when others then
              if sqlerrm like '%stable_limit%' then
                null;
              else
                raise;
              end if;
          end;
        end loop;
        if not handed then
          raise exception 'deletion_blocked';
        end if;
      end if;
    end loop;

    update public.stable_memberships
      set display_name = 'Deleted user'
      where user_id = p_user;
    delete from public.stable_memberships
      where user_id = p_user
        and exists (
          select 1 from public.member_stables s
          where s.id = stable_id and s.owner_id <> p_user
        );
    delete from public.stable_invitations
      where invited_by = p_user and accepted_at is null;
  end if;

  -- Horses other people still use stay. Lead ownership moves to an accepted co-owner.
  if to_regclass('public.owner_horses') is not null then
    for horse in
      select h.id, h.name
      from public.owner_horses h
      where h.owner_id = p_user
      for update
    loop
      has_coowners := false;
      has_care := false;
      next_owner := null;
      if to_regclass('public.owner_horse_members') is not null then
        select m.account_id into next_owner
        from public.owner_horse_members m
        join public.accounts a on a.id = m.account_id
        where m.horse_id = horse.id
          and m.account_id <> p_user
          and m.status = 'accepted'
          and a.status = 'active'
        order by m.accepted_at nulls last, m.account_id
        limit 1;
        has_coowners := next_owner is not null
          or exists (
            select 1 from public.owner_horse_members m
            where m.horse_id = horse.id and m.account_id <> p_user and m.status = 'accepted'
          );
      end if;
      if to_regclass('public.care_providers') is not null then
        has_care := exists (
          select 1 from public.care_providers c
          where c.horse_id = horse.id and c.status in ('pending', 'active')
        );
      end if;

      if next_owner is not null then
        update public.owner_horses set owner_id = next_owner, updated_at = now() where id = horse.id;
        delete from public.owner_horse_members where horse_id = horse.id and account_id = next_owner;
        transferred_horses := transferred_horses || jsonb_build_array(
          jsonb_build_object('horseId', horse.id, 'name', horse.name, 'newOwnerId', next_owner)
        );
      elsif has_coowners or has_care then
        kept_horses := kept_horses || jsonb_build_array(
          jsonb_build_object('horseId', horse.id, 'name', horse.name)
        );
        update public.owner_horses set visibility = 'private', updated_at = now() where id = horse.id;
      else
        delete from public.owner_horses where id = horse.id;
      end if;
    end loop;

    if to_regclass('public.owner_horse_members') is not null then
      delete from public.owner_horse_members where account_id = p_user;
    end if;
  end if;

  -- Messages stay for the other people in the thread. Only the sender label changes.
  if to_regclass('public.personal_messages') is not null then
    update public.personal_messages set sender = 'Deleted user' where sender_id = p_user;
  end if;
  if to_regclass('public.member_messages') is not null then
    update public.member_messages set sender = 'Deleted user' where sender_id = p_user;
  end if;
  if to_regclass('public.personal_conversations') is not null then
    update public.personal_conversations
      set member_names = member_names || jsonb_build_object(p_user::text, 'Deleted user')
      where member_ids @> array[p_user];
  end if;
  if to_regclass('public.member_posts') is not null then
    update public.member_posts set author = 'Deleted user' where author_id = p_user;
  end if;
  if to_regclass('public.marketplace_listings') is not null then
    update public.marketplace_listings set seller_name = 'Deleted user' where seller_id = p_user;
  end if;
  if to_regclass('public.community_profiles') is not null then
    update public.community_profiles
      set headline = '', listed = false, inventory_visibility = 'private', show_earnings = false, updated_at = now()
      where user_id = p_user;
  end if;

  -- Personal-only rows.
  if to_regclass('public.community_follows') is not null then
    delete from public.community_follows where follower_id = p_user or followee_id = p_user;
  end if;
  if to_regclass('public.member_watchlist') is not null then
    delete from public.member_watchlist where user_id = p_user;
  end if;
  if to_regclass('public.racing_notes') is not null then
    delete from public.racing_notes where user_id = p_user;
  end if;
  if to_regclass('public.racing_preferences') is not null then
    delete from public.racing_preferences where user_id = p_user;
  end if;
  if to_regclass('public.push_subscriptions') is not null then
    delete from public.push_subscriptions where user_id = p_user;
  end if;
  if to_regclass('public.account_avatars') is not null then
    delete from public.account_avatars where account_id = p_user;
  end if;
  if to_regclass('public.account_passkeys') is not null then
    delete from public.account_passkeys where account_id = p_user;
  end if;
  if to_regclass('public.account_google_links') is not null then
    delete from public.account_google_links where account_id = p_user;
  end if;
  if to_regclass('public.webauthn_challenges') is not null then
    delete from public.webauthn_challenges where account_id = p_user;
  end if;
  if to_regclass('public.chat_blocks') is not null then
    delete from public.chat_blocks where user_id = p_user or blocked_id = p_user;
  end if;
  if to_regclass('public.notification_settings') is not null then
    delete from public.notification_settings where user_id = p_user;
  end if;

  -- Billing contact details that are not the invoice snapshot.
  if to_regclass('public.billing_profiles') is not null then
    update public.billing_profiles
      set name = 'Deleted user', email = '', line1 = '', line2 = '', city = '', region = '', postal = '',
          default_method_id = null, updated_at = now()
      where account_id = p_user;
  end if;
  if to_regclass('public.billing_methods') is not null then
    update public.billing_methods
      set holder_name = '', status = 'removed', removed_at = coalesce(removed_at, now())
      where account_id = p_user and status = 'active';
  end if;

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

  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'accounts' and column_name = 'phone_e164'
  ) then
    execute 'update public.accounts set phone_e164 = null, phone_verified_at = null, sms_opt_in_at = null, sms_opt_out_at = now(), push_enabled = false where id = $1'
      using p_user;
  end if;
  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'accounts' and column_name = 'referral_ref'
  ) then
    execute 'update public.accounts set referral_ref = null, referral_kind = null, utm_source = '''', utm_medium = '''', utm_campaign = '''' where id = $1'
      using p_user;
  end if;

  insert into public.account_events (account_id, actor_id, event, detail)
  values (
    p_user,
    p_user,
    'account.deleted',
    jsonb_build_object(
      'via', 'self',
      'transferredStables', transferred_stables,
      'transferredHorses', transferred_horses,
      'keptHorses', kept_horses
    )
  );

  return jsonb_build_object(
    'alreadyClosed', false,
    'accountId', p_user,
    'transferredStables', transferred_stables,
    'transferredHorses', transferred_horses,
    'keptHorses', kept_horses
  );
end $$;

revoke all on function public.close_own_account(uuid) from public, anon, authenticated, service_role;
grant execute on function public.close_own_account(uuid) to service_role;

notify pgrst, 'reload schema';
commit;
