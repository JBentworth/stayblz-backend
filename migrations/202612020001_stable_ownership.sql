-- LOCAL until a release is approved. Apply after 202611300001_member_joined_alerts.sql, before the backend that uses it.
-- Safe to re-run; applying it removes nothing.
--
-- A stable's owner can now leave it in two ways (user, 2026-12-02):
--
--   * Delete it permanently (delete_member_stable): team, invitations, inventory, tracker, feed, team chats, its Virtual
--     Stayblz list and its Barn office go. Sent invoices, payments, payouts, the ledger and the audit log stay (they have
--     no foreign key to stables on purpose), and deleted_stables keeps the name and contact details receipts show.
--     Unpaid invoices are closed. Refused while money is moving or the balance isn't zero: nobody could pay it out later.
--   * Hand it over to someone on the team and leave (transfer_member_stable). The old owner's payout bank is cleared.
--
-- RLS on, no browser grants; everything through the service role.

begin;

create table if not exists public.deleted_stables (
  id uuid primary key,
  name text not null,
  -- {name, email, phone} as bills showed them; null when the stable never set up payments.
  bill_from jsonb check (bill_from is null or jsonb_typeof(bill_from) = 'object'),
  deleted_by uuid not null,
  deleted_at timestamptz not null default now()
);
alter table public.deleted_stables enable row level security;
revoke all on table public.deleted_stables from public, anon, authenticated;
grant select, insert, update, delete on table public.deleted_stables to service_role;

-- ---------- Receipts keep the stable's name ----------
create or replace function public.billing_stable_name(p_stable uuid) returns text
language sql stable set search_path = '' as $$
  select coalesce((select s.name from public.member_stables s where s.id = p_stable),
                  (select d.name from public.deleted_stables d where d.id = p_stable))
$$;

-- These three are the same as in 202611210002, except that a deleted stable's name and details are still found.
create or replace function public.billing_invoice_json(i public.billing_invoices, p_lines boolean default true) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'id', i.id, 'number', i.number, 'issuer', i.issuer, 'kind', i.kind, 'status', i.status,
    'stableId', i.stable_id,
    'stableName', public.billing_stable_name(i.stable_id),
    'from', case when i.issuer = 'stable' then coalesce(
                   (select jsonb_build_object('name', m.legal_name, 'email', m.email, 'phone', m.phone)
                      from public.billing_merchants m where m.stable_id = i.stable_id),
                   (select d.bill_from from public.deleted_stables d where d.id = i.stable_id))
                 else jsonb_build_object('name', 'Stayblz', 'email', '', 'phone', '') end,
    'billTo', i.bill_to, 'clientId', i.client_id, 'accountId', i.account_id,
    'subscriptionId', i.subscription_id, 'catalogId', i.catalog_id, 'target', i.target,
    'currency', i.currency, 'subtotal', i.subtotal_cents, 'discount', i.discount_cents, 'couponCode', i.coupon_code,
    'taxRateBps', i.tax_rate_bps, 'tax', i.tax_cents, 'total', i.total_cents,
    'paid', i.amount_paid_cents, 'refunded', i.amount_refunded_cents,
    'due', case when i.status = 'open' then greatest(i.total_cents - i.amount_paid_cents, 0) else 0 end,
    'allowCard', i.allow_card, 'allowBank', i.allow_bank, 'memo', i.memo,
    'dueOn', i.due_on, 'issuedAt', i.issued_at, 'paidAt', i.paid_at, 'voidedAt', i.voided_at,
    'periodStart', i.period_start, 'periodEnd', i.period_end,
    'autoCollect', i.auto_collect, 'attempts', i.attempts, 'nextAttemptAt', i.next_attempt_at,
    'inFlight', exists (select 1 from public.billing_payments p where p.invoice_id = i.id and p.status in ('pending', 'processing')),
    'test', true,
    'createdAt', i.created_at, 'updatedAt', i.updated_at,
    'lines', case when p_lines then coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', l.id, 'category', l.category, 'description', l.description, 'quantity', l.quantity, 'unit', l.unit_cents,
        'shareBps', l.share_bps, 'taxable', l.taxable, 'amount', l.amount_cents, 'horseId', l.horse_id,
        'horseName', l.horse_name, 'serviceOn', l.service_on, 'chargeId', l.charge_id) order by l.position)
      from public.billing_invoice_lines l where l.invoice_id = i.id), '[]') end)
$$;

create or replace function public.billing_payments_for(p_account uuid, p_limit integer) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(public.billing_payment_json(p) || jsonb_build_object('invoiceNumber', i.number, 'kind', i.kind,
           'stableName', public.billing_stable_name(i.stable_id)) order by p.created_at desc), '[]')
  from public.billing_payments p join public.billing_invoices i on i.id = p.invoice_id
  where p.id in (select x.id from public.billing_payments x where x.account_id = p_account order by x.created_at desc
                  limit least(greatest(coalesce(p_limit, 50), 1), 500))
$$;

create or replace function public.billing_admin_payments(p_status text, p_limit integer, p_before timestamptz) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(public.billing_payment_json(p) || jsonb_build_object('invoiceNumber', i.number, 'kind', i.kind,
           'stableName', public.billing_stable_name(i.stable_id),
           'payer', case when i.issuer = 'stayblz' then (select jsonb_build_object('id', a.id, 'email', a.email,
                      'name', btrim(a.first_name || ' ' || a.last_name)) from public.accounts a where a.id = i.account_id) end)
           order by p.created_at desc), '[]')
  from public.billing_payments p join public.billing_invoices i on i.id = p.invoice_id
  where p.id in (select x.id from public.billing_payments x
         where (p_status is null or p_status = '' or x.status = p_status) and (p_before is null or x.created_at < p_before)
         order by x.created_at desc limit least(greatest(coalesce(p_limit, 50), 1), 200))
$$;

-- ---------- What stands in the way of deleting ----------
-- Null when nothing does. Under $1.00 left over doesn't count: payouts start at $1.00, so it could never be paid out.
create or replace function public.stable_delete_blocked(p_stable uuid) returns text
language plpgsql stable security definer set search_path = '' as $$
declare balance bigint;
begin
  if exists (select 1 from public.billing_payments where stable_id = p_stable and status in ('pending', 'processing')) then
    return 'payment_in_progress';
  end if;
  if exists (select 1 from public.billing_refunds where stable_id = p_stable and status = 'pending') then
    return 'refund_in_progress';
  end if;
  if exists (select 1 from public.billing_payouts where stable_id = p_stable and status = 'pending') then
    return 'payout_in_progress';
  end if;
  select (b ->> 'available')::bigint + (b ->> 'pending')::bigint into balance from public.billing_balance(p_stable) b;
  if balance < 0 or balance >= 100 then return 'balance_not_zero'; end if;
  return null;
end $$;

-- For the owner's dialog: what would go, and what stands in the way.
create or replace function public.stable_delete_check(p_user uuid, p_stable uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare s public.member_stables; b jsonb := public.billing_balance(p_stable);
begin
  select * into s from public.member_stables where id = p_stable and owner_id = p_user;
  if not found then raise exception 'not_stable_owner'; end if;
  return jsonb_build_object(
    'name', s.name,
    'members', (select count(*) from public.stable_memberships where stable_id = p_stable),
    'horses', (select count(*) from public.member_horses where stable_id = p_stable),
    'virtualHorses', (select count(*) from public.virtual_horses where stable_id = p_stable),
    'posts', (select count(*) from public.member_posts where stable_id = p_stable),
    'chats', (select count(*) from public.member_conversations where stable_id = p_stable),
    'unpaidInvoices', (select count(*) from public.billing_invoices where stable_id = p_stable and status = 'open'),
    'balanceCents', (b ->> 'available')::bigint + (b ->> 'pending')::bigint,
    'blocked', public.stable_delete_blocked(p_stable));
end $$;

-- ---------- Delete ----------
-- Returns the files to remove from storage and the people whose lists changed.
create or replace function public.delete_member_stable(p_user uuid, p_stable uuid, p_name text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare s public.member_stables; reason text; photos jsonb; files jsonb; people jsonb; closed integer;
begin
  select * into s from public.member_stables where id = p_stable for update;
  if not found or s.owner_id <> p_user then raise exception 'not_stable_owner'; end if;
  if btrim(coalesce(p_name, '')) <> btrim(s.name) then raise exception 'name_mismatch'; end if;

  -- Same order as the billing functions, so a payment, refund, payout or new invoice either finishes first or finds
  -- the stable's billing closed.
  perform 1 from public.billing_merchants where stable_id = p_stable for update;
  perform 1 from public.billing_payments where stable_id = p_stable order by id for update;
  perform 1 from public.billing_invoices where stable_id = p_stable order by id for update;
  reason := public.stable_delete_blocked(p_stable);
  if reason is not null then raise exception 'blocked_%', reason; end if;

  select coalesce(jsonb_agg(inventory #>> '{photo,path}'), '[]') into photos
    from public.member_horses where stable_id = p_stable and inventory #>> '{photo,path}' is not null;
  -- A file forwarded to a chat outside this stable stays for that chat.
  select coalesce(jsonb_agg(f.path), '[]') into files from (
    (select m.attachment ->> 'path' as path from public.member_messages m
       join public.member_conversations c on c.id = m.conversation_id
      where c.stable_id = p_stable and m.attachment ->> 'path' is not null
     except
     (select o.attachment ->> 'path' from public.personal_messages o where o.attachment is not null
      union all
      select o.attachment ->> 'path' from public.member_messages o
        join public.member_conversations oc on oc.id = o.conversation_id
       where o.attachment is not null and oc.stable_id <> p_stable))
    union
    select c.photo from public.member_conversations c where c.stable_id = p_stable and c.photo is not null) f;
  select coalesce(jsonb_agg(user_id), '[]') into people from public.stable_memberships where stable_id = p_stable;

  insert into public.deleted_stables (id, name, bill_from, deleted_by)
  values (s.id, s.name, (select jsonb_build_object('name', m.legal_name, 'email', m.email, 'phone', m.phone)
                           from public.billing_merchants m where m.stable_id = p_stable), p_user);

  -- Sent and unpaid: cancelled. Partly paid ones can't be void (billing_invoice_void), so they're uncollectible.
  update public.billing_invoices set
    status = case when amount_paid_cents > 0 then 'uncollectible' else 'void' end,
    voided_at = case when amount_paid_cents > 0 then voided_at else now() end,
    auto_collect = false, next_attempt_at = null, pay_token = null, updated_at = now()
   where stable_id = p_stable and status = 'open';
  get diagnostics closed = row_count;
  delete from public.billing_invoices where stable_id = p_stable and status = 'draft';
  perform public.billing_event(p_user, null, p_stable, null, null, 'stable.deleted',
    jsonb_build_object('name', s.name, 'invoicesClosed', closed));

  -- These point at the stable without a foreign key.
  delete from public.chat_alerts where stable_id = p_stable;
  update public.chat_scheduled_notes set chat_kind = null, chat_id = null, stable_id = null, updated_at = now()
   where stable_id = p_stable;

  -- Everything else that belongs to the stable goes with it (on delete cascade).
  delete from public.member_stables where id = p_stable;
  return jsonb_build_object('photos', photos, 'chatFiles', files, 'memberIds', people);
end $$;

-- ---------- Hand over and leave ----------
create or replace function public.transfer_member_stable(p_user uuid, p_stable uuid, p_target uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare s public.member_stables; target public.stable_memberships;
begin
  if p_target is null or p_target = p_user then raise exception 'invalid_new_owner'; end if;
  -- The same lock create_member_stable takes, so the new owner can't pass ten stables by doing both at once.
  perform pg_advisory_xact_lock(hashtextextended(p_target::text, 0));
  select * into s from public.member_stables where id = p_stable for update;
  if not found or s.owner_id <> p_user then raise exception 'not_stable_owner'; end if;
  select * into target from public.stable_memberships where stable_id = p_stable and user_id = p_target for update;
  if not found or exists (select 1 from public.accounts a where a.id = p_target and a.status <> 'active') then
    raise exception 'invalid_new_owner';
  end if;
  if (select count(*) from public.member_stables where owner_id = p_target) >= 10 then raise exception 'stable_limit'; end if;
  perform 1 from public.billing_merchants where stable_id = p_stable for update;
  if exists (select 1 from public.billing_payouts where stable_id = p_stable and status = 'pending') then
    raise exception 'blocked_payout_in_progress';
  end if;

  update public.member_stables set owner_id = p_target where id = p_stable;
  update public.stable_memberships set role = 'owner' where stable_id = p_stable and user_id = p_target;
  delete from public.stable_memberships where stable_id = p_stable and user_id = p_user;
  -- Their open invitations couldn't be accepted any more (the inviter has to be on the team).
  delete from public.stable_invitations where stable_id = p_stable and invited_by = p_user and accepted_at is null;
  -- The stable's money must never go to the previous owner's bank.
  update public.billing_merchants set payout = '{}', payout_ref = null, updated_at = now() where stable_id = p_stable;
  perform public.billing_event(p_user, p_target, p_stable, null, null, 'stable.transferred', jsonb_build_object('name', s.name));
  return jsonb_build_object('ownerId', p_target, 'ownerName', target.display_name);
end $$;

-- ---------- The API's service role only ----------
do $$ declare f text; begin
  foreach f in array array['billing_stable_name(uuid)', 'billing_invoice_json(public.billing_invoices, boolean)',
    'billing_payments_for(uuid, integer)', 'billing_admin_payments(text, integer, timestamptz)',
    'stable_delete_blocked(uuid)', 'stable_delete_check(uuid, uuid)', 'delete_member_stable(uuid, uuid, text)',
    'transfer_member_stable(uuid, uuid, uuid)'] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end $$;

notify pgrst, 'reload schema';
commit;
