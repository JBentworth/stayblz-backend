-- A person's approval of a Stayblz paid-feature price. Additive. Not applied by this file.
-- stable_id matches member_stables.id (uuid). user_id matches auth.users.id (uuid), the same id as accounts.id.
begin;

create table if not exists public.paid_feature_consents (
  id uuid primary key default gen_random_uuid(),
  stable_id uuid references public.member_stables(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  feature_key text not null check (feature_key in ('sms', 'bank_link', 'ai_collections', 'postgrid_mail')),
  price_summary text not null check (char_length(btrim(price_summary)) between 1 and 240),
  price_cents integer,
  billing_unit text not null check (billing_unit in ('per_segment', 'monthly', 'per_piece')),
  terms_version text not null check (char_length(btrim(terms_version)) between 1 and 40),
  accepted_at timestamptz not null default now(),
  ip_address text check (ip_address is null or char_length(ip_address) <= 80),
  user_agent text check (user_agent is null or char_length(user_agent) <= 300),
  revoked_at timestamptz
);

create index if not exists paid_feature_consents_stable
  on public.paid_feature_consents (stable_id, feature_key, accepted_at desc);

create index if not exists paid_feature_consents_user
  on public.paid_feature_consents (user_id, feature_key);

alter table public.paid_feature_consents enable row level security;
revoke all on public.paid_feature_consents from public, anon, authenticated;
grant select, insert, update, delete on public.paid_feature_consents to service_role;

notify pgrst, 'reload schema';
commit;
