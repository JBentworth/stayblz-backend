-- Imported clients need no new columns. Imported invoices keep the original number,
-- stay out of autopay and pay links until the stable asks, and are marked source = imported.
-- Additive. Not applied here.

alter table public.billing_invoices
  add column source text not null default 'stayblz' check (source in ('stayblz', 'imported')),
  add column external_number text not null default '' check (length(external_number) <= 40),
  add column reminders_on boolean not null default false;

create unique index billing_invoices_external on public.billing_invoices (stable_id, lower(external_number))
  where external_number <> '' and status <> 'void';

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
    'test', coalesce((select bool_or(p.test) from public.billing_payments p
                       where p.invoice_id = i.id and p.channel <> 'offline' and p.status = 'succeeded'),
                     (select s.mode = 'test' from public.billing_settings s where s.id)),
    'createdAt', i.created_at, 'updatedAt', i.updated_at,
    'source', i.source, 'externalNumber', i.external_number, 'remindersOn', i.reminders_on,
    'lines', case when p_lines then coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', l.id, 'category', l.category, 'description', l.description, 'quantity', l.quantity, 'unit', l.unit_cents,
        'shareBps', l.share_bps, 'taxable', l.taxable, 'amount', l.amount_cents, 'horseId', l.horse_id,
        'horseName', l.horse_name, 'serviceOn', l.service_on, 'chargeId', l.charge_id) order by l.position)
      from public.billing_invoice_lines l where l.invoice_id = i.id), '[]') end)
$$;

drop function public.billing_stable_invoices(uuid, text, uuid, integer, timestamptz);
create function public.billing_stable_invoices(p_stable uuid, p_status text, p_client uuid, p_limit integer, p_before timestamptz, p_source text default null)
returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(public.billing_invoice_json(i, false) order by i.created_at desc), '[]')
  from public.billing_invoices i
  where i.id in (select x.id from public.billing_invoices x
     where x.stable_id = p_stable
       and (p_status is null or p_status = '' or x.status = p_status
            or (p_status = 'overdue' and x.status = 'open' and x.due_on < now()::date))
       and (p_client is null or x.client_id = p_client)
       and (p_before is null or x.created_at < p_before)
       and (p_source is null or p_source = '' or x.source = p_source)
     order by x.created_at desc limit least(greatest(coalesce(p_limit, 50), 1), 200))
$$;

-- Ready rows only. One savepoint per client so a repeated email is skipped, not the whole batch.
create function public.billing_import_clients(p_stable uuid, p_actor uuid, p_rows jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare item jsonb; added integer := 0; skipped integer := 0; failed integer := 0; cid uuid;
begin
  if p_rows is null or jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) > 500 then
    raise exception 'invalid_import';
  end if;
  for item in select * from jsonb_array_elements(p_rows) loop
    begin
      if length(btrim(coalesce(item ->> 'name', ''))) not between 1 and 120 then
        failed := failed + 1;
        continue;
      end if;
      if coalesce(item ->> 'email', '') <> '' and exists (
        select 1 from public.billing_clients
         where stable_id = p_stable and not archived and lower(email) = lower(item ->> 'email')) then
        skipped := skipped + 1;
        continue;
      end if;
      insert into public.billing_clients (stable_id, name, email, phone, company, notes, created_by)
      values (p_stable, btrim(item ->> 'name'), lower(left(coalesce(item ->> 'email', ''), 254)),
        left(coalesce(item ->> 'phone', ''), 40), left(coalesce(item ->> 'company', ''), 120),
        left(coalesce(item ->> 'notes', ''), 1000), p_actor)
      returning id into cid;
      added := added + 1;
    exception when others then
      failed := failed + 1;
    end;
  end loop;
  return jsonb_build_object('added', added, 'skipped', skipped, 'failed', failed);
end $$;

-- One invoice object: clientId or newClient, lines, dates, paidCents. No pay link, no email, no autopay.
create function public.billing_import_invoices(p_stable uuid, p_actor uuid, p_rows jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare item jsonb; line jsonb; added integer := 0; skipped integer := 0; failed integer := 0;
  cid uuid; inv public.billing_invoices; ext text; num text; n integer; pos integer; paid bigint; total bigint;
begin
  if p_rows is null or jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) > 500 then
    raise exception 'invalid_import';
  end if;
  for item in select * from jsonb_array_elements(p_rows) loop
    begin
      ext := left(btrim(coalesce(item ->> 'externalNumber', '')), 40);
      if ext <> '' and exists (
        select 1 from public.billing_invoices
         where stable_id = p_stable and status <> 'void'
           and (lower(external_number) = lower(ext) or lower(number) = lower(ext))) then
        skipped := skipped + 1;
        continue;
      end if;
      cid := null;
      if coalesce(item ->> 'clientId', '') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
        select id into cid from public.billing_clients
         where id = (item ->> 'clientId')::uuid and stable_id = p_stable and not archived;
      end if;
      if cid is null and item ? 'newClient' then
        if coalesce(item #>> '{newClient,email}', '') <> '' then
          select id into cid from public.billing_clients
           where stable_id = p_stable and not archived and lower(email) = lower(item #>> '{newClient,email}') limit 1;
        end if;
        if cid is null then
          insert into public.billing_clients (stable_id, name, email, phone, company, notes, created_by)
          values (p_stable, btrim(item #>> '{newClient,name}'), lower(left(coalesce(item #>> '{newClient,email}', ''), 254)),
            left(coalesce(item #>> '{newClient,phone}', ''), 40), '', '', p_actor)
          returning id into cid;
        end if;
      end if;
      if cid is null then
        failed := failed + 1;
        continue;
      end if;
      if ext <> '' then
        num := ext;
      else
        n := 1 + coalesce((select count(*) from public.billing_invoices where stable_id = p_stable and number like 'IMP-%'), 0);
        loop
          num := 'IMP-' || lpad(n::text, 4, '0');
          exit when not exists (select 1 from public.billing_invoices where stable_id = p_stable and number = num);
          n := n + 1;
        end loop;
      end if;
      insert into public.billing_invoices (number, issuer, stable_id, kind, client_id, status, source, external_number,
        memo, due_on, issued_at, allow_card, allow_bank, auto_collect, reminders_on, pay_token, created_by)
      select num, 'stable', p_stable, 'stable', c.id, 'open', 'imported', ext,
        left(coalesce(item ->> 'notes', ''), 1000), (item ->> 'dueOn')::date, (item ->> 'issuedOn')::timestamptz,
        true, true, false, false, null, p_actor
      from public.billing_clients c where c.id = cid
      returning * into inv;
      update public.billing_invoices set bill_to = jsonb_build_object('name', c.name, 'email', c.email, 'company', c.company, 'phone', c.phone)
        from public.billing_clients c where billing_invoices.id = inv.id and c.id = cid;
      pos := 0;
      for line in select * from jsonb_array_elements(item -> 'lines') loop
        insert into public.billing_invoice_lines (invoice_id, position, category, description, quantity, unit_cents, amount_cents)
        values (inv.id, pos, 'other', left(btrim(coalesce(line ->> 'description', 'Imported charge')), 200), 1,
          (line ->> 'amountCents')::bigint, (line ->> 'amountCents')::bigint);
        pos := pos + 1;
      end loop;
      perform public.billing_invoice_recalc(inv.id);
      select * into inv from public.billing_invoices where id = inv.id;
      paid := coalesce((item ->> 'paidCents')::bigint, 0);
      total := inv.total_cents;
      if paid < 0 or paid > total or pos < 1 or total <= 0 then
        raise exception 'invalid_import_row';
      end if;
      if paid > 0 then
        perform public.billing_pay_start(inv.id, null, 'offline', null, '{}'::jsonb, paid,
          'imp' || replace(inv.id::text, '-', ''), p_actor, false, 'other', 'Imported', 'offline', true);
      end if;
      added := added + 1;
    exception when others then
      failed := failed + 1;
    end;
  end loop;
  return jsonb_build_object('added', added, 'skipped', skipped, 'failed', failed);
end $$;

-- Send makes a pay link and tells a Stayblz client. Reminders only turn on autopay when one already exists.
create function public.billing_import_release(p_stable uuid, p_actor uuid, p_ids uuid[], p_mode text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare inv public.billing_invoices; iid uuid; acct uuid; n integer := 0; alerts jsonb := '[]'; targets jsonb := '[]'; one jsonb;
begin
  if p_mode not in ('send', 'reminders') or p_ids is null or cardinality(p_ids) > 100 then
    raise exception 'invalid_import';
  end if;
  foreach iid in array p_ids loop
    select * into inv from public.billing_invoices where id = iid and stable_id = p_stable and source = 'imported' and status = 'open' for update;
    if not found then continue; end if;
    acct := inv.account_id;
    if acct is null and coalesce(inv.bill_to ->> 'email', '') <> '' then
      select a.id into acct from public.accounts a where lower(a.email) = lower(inv.bill_to ->> 'email') and a.status = 'active' limit 1;
    end if;
    if p_mode = 'send' then
      update public.billing_invoices set
        pay_token = coalesce(pay_token, replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '')),
        account_id = coalesce(account_id, acct),
        updated_at = now()
      where id = inv.id returning * into inv;
      perform public.billing_event(p_actor, acct, p_stable, inv.id, null, 'invoice.sent',
        jsonb_build_object('number', inv.number, 'total', inv.total_cents, 'imported', true));
      if acct is not null then
        one := public.billing_alert(array[acct], 'New bill from ' || coalesce((select name from public.member_stables where id = p_stable), 'a stable'),
          coalesce(inv.number, 'Invoice') || ' · ' || public.billing_money(greatest(inv.total_cents - inv.amount_paid_cents, 0)) || ' due ' || to_char(inv.due_on, 'Mon FMDD'),
          '/billing/invoices/' || inv.id, inv.id);
        alerts := alerts || coalesce(one -> 'alerts', '[]'::jsonb);
        targets := targets || coalesce(one -> 'targets', '[]'::jsonb);
      end if;
    else
      update public.billing_invoices set reminders_on = true, account_id = coalesce(account_id, acct), updated_at = now()
        where id = inv.id returning * into inv;
      if acct is not null and exists (
        select 1 from public.billing_autopay a join public.billing_methods bm on bm.id = a.method_id
         where a.account_id = acct and a.stable_id = p_stable and bm.status = 'active') then
        update public.billing_invoices set auto_collect = true, next_attempt_at = greatest(inv.due_on::timestamptz, now())
          where id = inv.id;
      end if;
    end if;
    n := n + 1;
  end loop;
  return jsonb_build_object('updated', n, 'notify', jsonb_build_object('alerts', alerts, 'targets', targets));
end $$;

do $$
declare f record;
begin
  for f in select p.oid::regprocedure as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and p.proname like 'billing\_%' loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    execute format('grant execute on function %s to service_role', f.sig);
  end loop;
end $$;
