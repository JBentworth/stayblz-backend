-- Paid Stayblz AI runs. Additive. Not applied by deploy.
-- Jason must approve running this file. Pair: migrations/202701100001_ai_credit_ledger.down.sql
-- Safe to re-run. Does not charge a card or change Barn Office billing.

begin;

create table if not exists public.ai_credit_ledger (
  id uuid primary key default gen_random_uuid(),
  member_id uuid not null references public.accounts(id) on delete cascade,
  delta integer not null check (delta <> 0 and delta between -1000000 and 1000000),
  reason text not null check (reason in ('monthly_grant', 'purchase', 'usage', 'refund', 'adjustment')),
  source text not null check (source in ('stripe', 'apple', 'system')),
  external_id text not null check (char_length(btrim(external_id)) between 1 and 200),
  pack_id text check (pack_id is null or char_length(pack_id) between 1 and 40),
  amount_cents integer check (amount_cents is null or amount_cents between 0 and 100000000),
  feature text check (feature is null or char_length(feature) between 1 and 80),
  created_at timestamptz not null default now(),
  constraint ai_credit_ledger_external_id_key unique (external_id)
);

create index if not exists ai_credit_ledger_member_created
  on public.ai_credit_ledger (member_id, created_at desc);
create index if not exists ai_credit_ledger_member_reason
  on public.ai_credit_ledger (member_id, reason, created_at desc);

create table if not exists public.ai_credit_settings (
  member_id uuid primary key references public.accounts(id) on delete cascade,
  auto_refill_enabled boolean not null default false,
  auto_refill_pack_id text check (auto_refill_pack_id is null or char_length(auto_refill_pack_id) between 1 and 40),
  auto_refill_threshold integer not null default 10 check (auto_refill_threshold between 0 and 100000),
  monthly_spend_cap_cents integer check (monthly_spend_cap_cents is null or monthly_spend_cap_cents between 0 and 100000000),
  refill_in_flight boolean not null default false,
  last_refill_at timestamptz,
  stripe_customer_id text check (stripe_customer_id is null or char_length(stripe_customer_id) between 1 and 80),
  stripe_payment_method_id text check (stripe_payment_method_id is null or char_length(stripe_payment_method_id) between 1 and 80),
  updated_at timestamptz not null default now()
);

alter table public.ai_credit_ledger enable row level security;
alter table public.ai_credit_settings enable row level security;
revoke all on public.ai_credit_ledger, public.ai_credit_settings from public, anon, authenticated;
grant select, insert, update, delete on public.ai_credit_ledger, public.ai_credit_settings to service_role;

create or replace function public.ai_credit_balance(p_member uuid)
returns integer
language sql
stable
as $$
  select coalesce(sum(delta), 0)::integer from public.ai_credit_ledger where member_id = p_member;
$$;

create or replace function public.ai_credit_apply(
  p_member uuid,
  p_delta integer,
  p_reason text,
  p_source text,
  p_external_id text,
  p_included integer,
  p_period_key text,
  p_pack_id text default null,
  p_amount_cents integer default null,
  p_feature text default null
) returns jsonb
language plpgsql
as $$
declare
  existing public.ai_credit_ledger%rowtype;
  grant_id text;
  bal integer;
  inserted public.ai_credit_ledger%rowtype;
begin
  if p_member is null or p_delta is null or p_delta = 0 then
    raise exception 'ai_credit_invalid';
  end if;
  perform pg_advisory_xact_lock(hashtext('ai_credit:' || p_member::text));

  grant_id := 'monthly_grant:' || p_member::text || ':' || coalesce(p_period_key, '');
  if p_included is not null and p_included > 0 and coalesce(p_period_key, '') <> '' then
    insert into public.ai_credit_ledger (member_id, delta, reason, source, external_id)
    values (p_member, p_included, 'monthly_grant', 'system', grant_id)
    on conflict (external_id) do nothing;
  end if;

  select * into existing from public.ai_credit_ledger where external_id = p_external_id;
  if found then
    bal := public.ai_credit_balance(p_member);
    return jsonb_build_object('ok', true, 'replayed', true, 'balance', bal, 'id', existing.id);
  end if;

  bal := public.ai_credit_balance(p_member);
  if p_delta < 0 and bal + p_delta < 0 then
    raise exception 'ai_runs_exhausted';
  end if;

  insert into public.ai_credit_ledger (
    member_id, delta, reason, source, external_id, pack_id, amount_cents, feature
  ) values (
    p_member, p_delta, p_reason, p_source, p_external_id, p_pack_id, p_amount_cents, p_feature
  ) returning * into inserted;

  bal := public.ai_credit_balance(p_member);
  return jsonb_build_object('ok', true, 'replayed', false, 'balance', bal, 'id', inserted.id);
end;
$$;

revoke all on function public.ai_credit_balance(uuid) from public, anon, authenticated;
revoke all on function public.ai_credit_apply(uuid, integer, text, text, text, integer, text, text, integer, text) from public, anon, authenticated;
grant execute on function public.ai_credit_balance(uuid) to service_role;
grant execute on function public.ai_credit_apply(uuid, integer, text, text, text, integer, text, text, integer, text) to service_role;

notify pgrst, 'reload schema';
commit;
