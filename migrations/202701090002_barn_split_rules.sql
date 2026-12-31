-- Split rules per charge type, and dated owner-share changes.
-- Additive. Not applied by deploy. Bill owners keeps today's share split until this file is applied.

begin;

create table if not exists public.barn_charge_split_rules (
  stable_id uuid not null,
  category text not null check (category in ('training', 'board', 'vet', 'farrier', 'transport', 'race_fees', 'jockey', 'supplies', 'breeding', 'sale', 'other', 'credit')),
  mode text not null check (mode in ('shares', 'client')),
  client_id uuid,
  updated_by uuid,
  updated_at timestamptz not null default now(),
  primary key (stable_id, category),
  check (mode <> 'client' or client_id is not null)
);

create table if not exists public.barn_horse_share_changes (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid not null,
  horse_id uuid not null,
  effective_on date not null,
  owners jsonb not null default '[]'::jsonb,
  created_by uuid,
  created_at timestamptz not null default now(),
  unique (horse_id, effective_on)
);

create index if not exists barn_horse_share_changes_horse
  on public.barn_horse_share_changes (stable_id, horse_id, effective_on desc);

alter table public.barn_charge_split_rules enable row level security;
alter table public.barn_horse_share_changes enable row level security;
revoke all on public.barn_charge_split_rules from public, anon, authenticated;
revoke all on public.barn_horse_share_changes from public, anon, authenticated;
grant select, insert, update, delete on public.barn_charge_split_rules to service_role;
grant select, insert, update, delete on public.barn_horse_share_changes to service_role;

create or replace function public.billing_bill_owners(p_stable uuid, p_actor uuid, p_through date, p_horses uuid[]) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare ch record; o record; inv_id uuid; skipped jsonb := '[]'; made jsonb := '{}'; pos integer; any_line boolean;
  amt bigint; c public.billing_clients; m public.billing_merchants; result jsonb := '[]'; k text;
  rule public.barn_charge_split_rules; dated jsonb; owner jsonb;
begin
  select * into m from public.billing_merchants where stable_id = p_stable;
  for ch in select * from public.billing_charges
             where stable_id = p_stable and status = 'unbilled' and service_on <= coalesce(p_through, now()::date)
               and (p_horses is null or cardinality(p_horses) = 0 or horse_id = any(p_horses))
             order by service_on, created_at for update loop
    any_line := false;
    rule := null;
    dated := null;
    if ch.client_id is null and ch.horse_id is not null then
      select * into rule from public.barn_charge_split_rules
       where stable_id = p_stable and category = ch.category;
      select owners into dated from public.barn_horse_share_changes
       where stable_id = p_stable and horse_id = ch.horse_id and effective_on <= ch.service_on
       order by effective_on desc limit 1;
    end if;
    for o in
      select ch.client_id as client_id, null::integer as share_bps where ch.client_id is not null
      union all
      select rule.client_id, 10000
       where ch.client_id is null and rule.mode = 'client' and rule.client_id is not null
      union all
      select (share_row ->> 'clientId')::uuid, (share_row ->> 'shareBps')::integer
        from jsonb_array_elements(coalesce(dated, '[]'::jsonb)) share_row
       where ch.client_id is null and (rule.mode is null or rule.mode = 'shares') and dated is not null
      union all
      select ho.client_id, ho.share_bps from public.billing_horse_owners ho
       where ch.client_id is null and ch.horse_id is not null and ho.horse_id = ch.horse_id
         and (rule.mode is null or rule.mode = 'shares') and dated is null
    loop
      select * into c from public.billing_clients where id = o.client_id and not archived;
      if not found then continue; end if;
      amt := public.billing_line_amount(ch.quantity, ch.unit_cents, o.share_bps);
      if amt = 0 then continue; end if;
      k := c.id::text;
      if made ? k then
        inv_id := (made ->> k)::uuid;
      else
        insert into public.billing_invoices (issuer, stable_id, kind, client_id, bill_to, status, memo, created_by,
          allow_card, allow_bank)
        values ('stable', p_stable, 'stable', c.id,
          jsonb_build_object('name', c.name, 'email', c.email, 'company', c.company, 'phone', c.phone), 'draft',
          coalesce(m.default_memo, ''), p_actor, coalesce(m.accept_card, true), coalesce(m.accept_bank, true))
        returning id into inv_id;
        made := made || jsonb_build_object(k, inv_id);
      end if;
      select coalesce(max(position) + 1, 0) into pos from public.billing_invoice_lines where invoice_id = inv_id;
      if pos > 199 then raise exception 'too_many_lines'; end if;
      insert into public.billing_invoice_lines (invoice_id, position, category, description, quantity, unit_cents, share_bps,
        amount_cents, horse_id, horse_name, service_on, charge_id)
      values (inv_id, pos, ch.category, ch.description, ch.quantity, ch.unit_cents, o.share_bps, amt, ch.horse_id,
        ch.horse_name, ch.service_on, ch.id);
      any_line := true;
    end loop;
    if any_line then
      update public.billing_charges set status = 'billed', billed_at = now(), updated_at = now() where id = ch.id;
    else
      skipped := skipped || jsonb_build_array(jsonb_build_object('chargeId', ch.id, 'horseName', ch.horse_name,
        'description', ch.description, 'amount', ch.amount_cents,
        'reason', case when ch.horse_id is null and ch.client_id is null then 'no_payer' else 'no_owners' end));
    end if;
  end loop;
  for k in select jsonb_object_keys(made) loop
    perform public.billing_invoice_recalc((made ->> k)::uuid);
    result := result || jsonb_build_array((select public.billing_invoice_json(i, false) from public.billing_invoices i
                                            where i.id = (made ->> k)::uuid));
  end loop;
  if jsonb_array_length(result) > 0 then
    perform public.billing_event(p_actor, null, p_stable, null, null, 'invoice.bill_owners',
      jsonb_build_object('invoices', jsonb_array_length(result), 'skipped', jsonb_array_length(skipped)));
  end if;
  return jsonb_build_object('invoices', result, 'skipped', skipped);
end $$;

notify pgrst, 'reload schema';
commit;
