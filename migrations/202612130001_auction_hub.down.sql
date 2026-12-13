-- Undo 202612130001_auction_hub.sql. Does not delete private catalog PDFs from the archive buckets.
begin;

delete from public.billing_catalog where id in ('hub_feature_7', 'hub_feature_30');
alter table public.billing_catalog drop constraint if exists billing_catalog_effect_check;
alter table public.billing_catalog add constraint billing_catalog_effect_check
  check (effect in ('marketplace_feature', 'stallion_feature'));

-- Restore the purchase functions from 202612110003 / 202611220001 (no hub branch).
create or replace function public.billing_after_paid(p_invoice uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare inv public.billing_invoices; cat public.billing_catalog; days integer;
begin
  select * into inv from public.billing_invoices where id = p_invoice;
  if inv.kind = 'subscription' and inv.subscription_id is not null then
    update public.billing_subscriptions set
      status = 'active',
      periods = greatest(periods, coalesce(inv.period_index, periods)),
      current_period_start = inv.period_start,
      current_period_end = inv.period_end,
      updated_at = now()
    where id = inv.subscription_id and status in ('incomplete', 'trialing', 'active', 'past_due')
      and (current_period_end is null or inv.period_end >= current_period_end or status = 'incomplete');
  elsif inv.kind = 'purchase' then
    select * into cat from public.billing_catalog where id = inv.catalog_id;
    days := cat.effect_days;
    if cat.effect = 'marketplace_feature' and inv.target ? 'listingId' then
      update public.marketplace_listings
         set featured_until = greatest(coalesce(featured_until, now()), now()) + make_interval(days => days)
       where id = (inv.target ->> 'listingId')::uuid;
    elsif cat.effect = 'stallion_feature' and inv.target ? 'stallionId' then
      update public.stallions
         set featured_until = greatest(coalesce(featured_until, now()), now()) + make_interval(days => days)
       where id = (inv.target ->> 'stallionId')::uuid;
    end if;
  end if;
end $$;

create or replace function public.billing_purchase(p_account uuid, p_product text, p_target jsonb, p_actor uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare cat public.billing_catalog; inv_id uuid; inv public.billing_invoices; prof public.billing_profiles; acct record; listing record;
  stallion record; label text := '';
begin
  select * into cat from public.billing_catalog where id = p_product;
  if not found or cat.kind <> 'product' or cat.status <> 'active' then raise exception 'product_unavailable'; end if;
  if cat.effect = 'marketplace_feature' then
    if p_target is null or not (p_target ? 'listingId') then raise exception 'invalid_target'; end if;
    select l.id, l.name, l.seller_id into listing from public.marketplace_listings l where l.id::text = p_target ->> 'listingId';
    if not found then raise exception 'listing_not_found'; end if;
    if listing.seller_id <> p_account then raise exception 'not_your_listing'; end if;
    label := ': ' || listing.name;
  elsif cat.effect = 'stallion_feature' then
    if p_target is null or not (p_target ? 'stallionId') then raise exception 'invalid_target'; end if;
    select s.id, s.name, s.owner_id, s.status into stallion from public.stallions s where s.id::text = p_target ->> 'stallionId';
    if not found or stallion.status = 'hidden' then raise exception 'stallion_not_found'; end if;
    if stallion.owner_id is distinct from p_account then raise exception 'not_your_stallion'; end if;
    if stallion.status <> 'published' then raise exception 'stallion_not_published'; end if;
    label := ': ' || stallion.name;
  end if;
  select * into inv from public.billing_invoices
   where account_id = p_account and kind = 'purchase' and catalog_id = cat.id and status = 'open' and target = p_target
   order by created_at desc limit 1 for update;
  if found then
    return jsonb_build_object('invoice', public.billing_invoice_json(inv, true), 'reused', true);
  end if;
  select * into prof from public.billing_profiles where account_id = p_account;
  select a.email, btrim(a.first_name || ' ' || a.last_name) as name into acct from public.accounts a where a.id = p_account;
  insert into public.billing_invoices (number, issuer, kind, account_id, bill_to, catalog_id, target, status, subtotal_cents,
    total_cents, due_on, issued_at, created_by)
  values ('SBZ-' || to_char(now(), 'YYYY') || '-' || lpad(nextval('public.billing_invoice_number')::text, 6, '0'),
    'stayblz', 'purchase', p_account,
    jsonb_build_object('name', coalesce(nullif(prof.name, ''), acct.name, ''), 'email', coalesce(nullif(prof.email, ''), acct.email, '')),
    cat.id, p_target, 'open', cat.amount_cents, cat.amount_cents, now()::date, now(), p_actor)
  returning id into inv_id;
  insert into public.billing_invoice_lines (invoice_id, position, category, description, quantity, unit_cents, amount_cents)
  values (inv_id, 0, 'purchase', left(cat.name || label, 200), 1, cat.amount_cents, cat.amount_cents);
  select * into inv from public.billing_invoices where id = inv_id;
  perform public.billing_event(p_actor, p_account, null, inv_id, null, 'purchase.started', jsonb_build_object('product', cat.id));
  return jsonb_build_object('invoice', public.billing_invoice_json(inv, true), 'reused', false);
end $$;

delete from public.notification_kinds where kind = 'auction';
delete from public.notification_categories where key = 'auctions';

drop table if exists public.hub_feature_photos;
drop table if exists public.hub_alert_sent;
drop table if exists public.hub_alert_queue;
drop table if exists public.hub_watches;
delete from public.hip_matches where hub_hip_id is not null;
drop index if exists public.hip_matches_hub_horse;
drop index if exists public.hip_matches_hub_stallion;
drop index if exists public.hip_matches_hub_owner;
alter table public.hip_matches drop constraint if exists hip_matches_one_catalog;
alter table public.hip_matches drop column if exists hub_hip_id;
alter table public.hip_matches alter column hip_id set not null;
drop table if exists public.hub_hips;
drop table if exists public.hub_sales;
drop table if exists public.hub_companies;
drop function if exists public.hub_sale_breed_check();

notify pgrst, 'reload schema';
commit;
