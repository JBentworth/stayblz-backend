-- Upcoming Auctions hub. Apply after 202612120001_auction_archive.sql.
-- Facts only: sale names, dates, places, catalog links, and hip lines. No catalog prose and no company photos.
-- NOT applied to production by this commit. Safe to run again. Undo with 202612130001_auction_hub.down.sql.
begin;

create table if not exists public.hub_companies (
  slug text primary key check (slug ~ '^[a-z0-9-]{2,40}$'),
  name text not null check (length(btrim(name)) between 2 and 120),
  breed text not null check (breed in ('TB', 'QH')),
  sales_page text not null check (sales_page ~ '^https://')
);

insert into public.hub_companies (slug, name, breed, sales_page) values
  ('fasig-tipton', 'Fasig-Tipton', 'TB', 'https://www.fasigtipton.com/calendar/2027'),
  ('keeneland', 'Keeneland', 'TB', 'https://www.keeneland.com/sales/'),
  ('obs', 'Ocala Breeders'' Sales', 'TB', 'https://obssales.com/sales-calendar/'),
  ('heritage-place', 'Heritage Place', 'QH', 'https://heritageplace.com/'),
  ('ruidoso', 'Ruidoso', 'QH', 'https://www.raceruidoso.com/horse-sales'),
  ('los-alamitos', 'Los Alamitos Equine Sale', 'QH', 'https://www.losalamitosequinesale.com/')
on conflict (slug) do update set name = excluded.name, breed = excluded.breed, sales_page = excluded.sales_page;

create table if not exists public.hub_sales (
  id uuid primary key default gen_random_uuid(),
  company text not null references public.hub_companies(slug),
  name text not null check (length(btrim(name)) between 2 and 160),
  breed text not null check (breed in ('TB', 'QH')),
  start_date date,
  end_date date,
  sessions text not null default '' check (length(sessions) <= 80),
  location text not null default '' check (length(location) <= 120),
  format text not null default 'live' check (format in ('live', 'digital', 'mixed')),
  catalog_url text not null default '' check (catalog_url = '' or catalog_url ~ '^https://'),
  hip_count integer check (hip_count is null or hip_count between 0 and 20000),
  status text not null default 'upcoming' check (status in ('upcoming', 'catalog_posted', 'bidding_open', 'in_progress', 'results')),
  source_url text not null default '' check (source_url = '' or source_url ~ '^https://'),
  origin text not null default 'crawl' check (origin in ('crawl', 'manual', 'csv')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (start_date is null or end_date is null or start_date <= end_date)
);
create unique index if not exists hub_sales_identity on public.hub_sales (company, lower(name), start_date);
create index if not exists hub_sales_when on public.hub_sales (start_date, breed, status);

create table if not exists public.hub_hips (
  id uuid primary key default gen_random_uuid(),
  sale_id uuid not null references public.hub_sales(id) on delete cascade,
  hip text not null check (hip ~ '^[0-9]{1,5}[A-Za-z]?$'),
  horse_name text not null default '' check (length(horse_name) <= 80),
  sex text not null default '' check (length(sex) <= 20),
  foaling_year integer check (foaling_year is null or foaling_year between 1980 and 2100),
  sire text not null default '' check (length(sire) <= 80),
  dam text not null default '' check (length(dam) <= 80),
  consignor text not null default '' check (length(consignor) <= 160),
  link_url text not null default '' check (link_url = '' or link_url ~ '^https://'),
  name_key text not null default '',
  sire_key text not null default '',
  dam_key text not null default '',
  horse_id uuid references public.racing_horses(id) on delete set null,
  stallion_id uuid references public.stallions(id) on delete set null,
  owner_horse_id uuid references public.owner_horses(id) on delete set null,
  seller_id uuid references public.accounts(id) on delete set null,
  featured_until timestamptz,
  created_at timestamptz not null default now(),
  unique (sale_id, hip)
);
create index if not exists hub_hips_name on public.hub_hips (name_key, foaling_year);
create index if not exists hub_hips_featured on public.hub_hips (featured_until desc) where featured_until is not null;

-- The archive matcher can point at a hub hip as well as a stored catalog hip.
alter table public.hip_matches alter column hip_id drop not null;
alter table public.hip_matches add column if not exists hub_hip_id uuid references public.hub_hips(id) on delete cascade;
alter table public.hip_matches drop constraint if exists hip_matches_one_catalog;
alter table public.hip_matches add constraint hip_matches_one_catalog check (
  (hip_id is not null and hub_hip_id is null) or (hip_id is null and hub_hip_id is not null)
);
create unique index if not exists hip_matches_hub_horse on public.hip_matches (hub_hip_id, horse_id) where hub_hip_id is not null and horse_id is not null;
create unique index if not exists hip_matches_hub_stallion on public.hip_matches (hub_hip_id, stallion_id) where hub_hip_id is not null and stallion_id is not null;
create unique index if not exists hip_matches_hub_owner on public.hip_matches (hub_hip_id, owner_horse_id) where hub_hip_id is not null and owner_horse_id is not null;

create table if not exists public.hub_watches (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts(id) on delete cascade,
  sale_id uuid references public.hub_sales(id) on delete cascade,
  hip_id uuid references public.hub_hips(id) on delete cascade,
  events text[] not null default '{catalog_posted,bidding_open,starts_today,results}',
  created_at timestamptz not null default now(),
  check ((sale_id is not null and hip_id is null) or (sale_id is null and hip_id is not null)),
  check (events <@ array['catalog_posted', 'bidding_open', 'starts_today', 'results', 'hip_update']::text[])
);
create unique index if not exists hub_watches_sale on public.hub_watches (account_id, sale_id) where sale_id is not null;
create unique index if not exists hub_watches_hip on public.hub_watches (account_id, hip_id) where hip_id is not null;

create table if not exists public.hub_alert_queue (
  account_id uuid not null references public.accounts(id) on delete cascade,
  target_key text not null check (length(target_key) between 3 and 80),
  lines text[] not null check (cardinality(lines) between 1 and 20),
  not_before timestamptz not null,
  primary key (account_id, target_key)
);

create table if not exists public.hub_alert_sent (
  account_id uuid not null references public.accounts(id) on delete cascade,
  target_key text not null,
  sent_at timestamptz not null,
  primary key (account_id, target_key)
);

create table if not exists public.hub_feature_photos (
  id uuid primary key default gen_random_uuid(),
  hip_id uuid not null references public.hub_hips(id) on delete cascade,
  account_id uuid not null references public.accounts(id) on delete cascade,
  storage_path text not null check (storage_path ~ '^hub/[0-9a-f-]{36}/[0-9a-f-]{36}\.(jpg|png|webp)$'),
  content_type text not null check (content_type in ('image/jpeg', 'image/png', 'image/webp')),
  bytes integer not null check (bytes between 1 and 8388608),
  created_at timestamptz not null default now()
);
create index if not exists hub_feature_photos_hip on public.hub_feature_photos (hip_id, created_at);

-- A sale's breed has to match its company. QH companies cannot list a TB sale.
create or replace function public.hub_sale_breed_check() returns trigger
language plpgsql set search_path = '' as $$
declare company_breed text;
begin
  select breed into company_breed from public.hub_companies where slug = new.company;
  if company_breed is null or new.breed is distinct from company_breed then
    raise exception 'breed_mismatch';
  end if;
  return new;
end $$;
drop trigger if exists hub_sales_breed on public.hub_sales;
create trigger hub_sales_breed before insert or update of company, breed on public.hub_sales
  for each row execute function public.hub_sale_breed_check();
revoke all on function public.hub_sale_breed_check() from public, anon, authenticated;

-- Alerts: one category, so the preferences page grows a toggle. Bell by default.
insert into public.notification_categories (key, label, description, sort, default_level, min_level, own_switches, audience)
values ('auctions', 'Auctions', 'Sales you asked to be alerted about, and hips you are watching.', 105, 'bell', 'off', false, 'everyone')
on conflict (key) do update set label = excluded.label, description = excluded.description, sort = excluded.sort,
  default_level = excluded.default_level, min_level = excluded.min_level;
insert into public.notification_kinds (kind, category, legacy) values ('auction', 'auctions', false)
on conflict (kind) do update set category = excluded.category;

-- Featured placement uses the same prices and lengths as the Marketplace Featured sponsorship.
alter table public.billing_catalog drop constraint if exists billing_catalog_effect_check;
alter table public.billing_catalog add constraint billing_catalog_effect_check
  check (effect in ('marketplace_feature', 'stallion_feature', 'hub_feature'));
insert into public.billing_catalog (id, kind, family, name, description, amount_cents, effect, effect_days, status, sort) values
  ('hub_feature_7', 'product', 'auctions', 'Featured auction horse - 7 days',
   'Your horse shows in Upcoming Auctions with a Featured tag for 7 days. Same price as a featured Marketplace listing.', 999, 'hub_feature', 7, 'active', 70),
  ('hub_feature_30', 'product', 'auctions', 'Featured auction horse - 30 days',
   'Your horse shows in Upcoming Auctions with a Featured tag for 30 days. Same price as a featured Marketplace listing.', 2999, 'hub_feature', 30, 'active', 71)
on conflict (id) do nothing;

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
    elsif cat.effect = 'hub_feature' and inv.target ? 'hipId' then
      update public.hub_hips
         set featured_until = greatest(coalesce(featured_until, now()), now()) + make_interval(days => days),
             seller_id = inv.account_id
       where id = (inv.target ->> 'hipId')::uuid;
    end if;
  end if;
end $$;

create or replace function public.billing_purchase(p_account uuid, p_product text, p_target jsonb, p_actor uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare cat public.billing_catalog; inv_id uuid; inv public.billing_invoices; prof public.billing_profiles; acct record; listing record;
  stallion record; hub record; label text := '';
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
  elsif cat.effect = 'hub_feature' then
    if p_target is null or not (p_target ? 'hipId') then raise exception 'invalid_target'; end if;
    select h.id, h.horse_name, h.hip into hub from public.hub_hips h where h.id::text = p_target ->> 'hipId';
    if not found then raise exception 'hip_not_found'; end if;
    label := ': hip ' || hub.hip;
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
revoke all on function public.billing_after_paid(uuid) from public, anon, authenticated;
revoke all on function public.billing_purchase(uuid, text, jsonb, uuid) from public, anon, authenticated;
grant execute on function public.billing_after_paid(uuid) to service_role;
grant execute on function public.billing_purchase(uuid, text, jsonb, uuid) to service_role;

do $$ declare t text; begin
  foreach t in array array['hub_companies', 'hub_sales', 'hub_hips', 'hub_watches', 'hub_alert_queue', 'hub_alert_sent', 'hub_feature_photos'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
  end loop;
end $$;

notify pgrst, 'reload schema';
commit;
