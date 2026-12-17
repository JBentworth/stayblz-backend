-- Barn Office: link a billing client to a Stayblz member, and store an invite the barn owner sends on purpose.
-- Not applied by deploy. The API still answers if this file has not been applied (null member, null invite, no 500).
-- Nothing in this file sends email or a text. Sending happens only when the API invite route is called.
--
-- billing_clients.linked_user_id is the member this client became after they accepted an invite.
-- billing_client_invites is one active (not yet accepted) invite per client. The token is the secret in the link.
-- billing_user_contacts_json matches a client's email or US phone to an active Stayblz account. Phone digits come
-- from auth.users.phone when that column exists, otherwise from the sign-in metadata key phone.

begin;

alter table public.billing_clients
  add column if not exists linked_user_id uuid references public.accounts(id) on delete set null;

create index if not exists billing_clients_linked_user
  on public.billing_clients (linked_user_id)
  where linked_user_id is not null;

create table if not exists public.billing_client_invites (
  id uuid primary key default gen_random_uuid(),
  client_id uuid not null references public.billing_clients(id) on delete cascade,
  stable_id uuid not null references public.member_stables(id) on delete cascade,
  invited_by_user_id uuid not null,
  token text not null,
  channel text not null,
  invited_at timestamptz not null default now(),
  accepted_at timestamptz,
  accepted_user_id uuid references public.accounts(id) on delete set null,
  constraint billing_client_invites_token_check check (token ~ '^[0-9a-f]{64}$'),
  constraint billing_client_invites_channel_check check (channel in ('link', 'email', 'sms'))
);

create unique index if not exists billing_client_invites_token on public.billing_client_invites (token);
create unique index if not exists billing_client_invites_pending
  on public.billing_client_invites (client_id)
  where accepted_at is null;
create index if not exists billing_client_invites_stable on public.billing_client_invites (stable_id, client_id);

alter table public.billing_client_invites enable row level security;
revoke all on public.billing_client_invites from public, anon, authenticated;
grant select, insert, update, delete on public.billing_client_invites to service_role;

create or replace function public.billing_user_contacts_json(p_emails text, p_phones text)
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  emails text[] := case when coalesce(p_emails, '') = '' then '{}'::text[] else string_to_array(p_emails, ',') end;
  phones text[] := case when coalesce(p_phones, '') = '' then '{}'::text[] else string_to_array(p_phones, ',') end;
  has_phone boolean;
  result jsonb;
begin
  if cardinality(emails) > 1000 then emails := emails[1:1000]; end if;
  if cardinality(phones) > 1000 then phones := phones[1:1000]; end if;
  if cardinality(emails) = 0 and cardinality(phones) = 0 then
    return '[]'::jsonb;
  end if;

  select exists (
    select 1 from information_schema.columns
    where table_schema = 'auth' and table_name = 'users' and column_name = 'phone'
  ) into has_phone;

  if has_phone then
    select coalesce(jsonb_agg(jsonb_build_object(
      'id', a.id,
      'email', lower(a.email),
      'firstName', a.first_name,
      'lastName', a.last_name,
      'status', a.status,
      'phoneDigits', case
        when d.digits ~ '^1[2-9][0-9]{9}$' then substr(d.digits, 2)
        when d.digits ~ '^[2-9][0-9]{9}$' then d.digits
        else ''
      end
    )), '[]'::jsonb)
    into result
    from public.accounts a
    join auth.users u on u.id = a.id
    cross join lateral (
      select regexp_replace(
        coalesce(nullif(btrim(u.phone), ''), u.raw_user_meta_data ->> 'phone', ''),
        '[^0-9]', '', 'g'
      ) as digits
    ) d
    where a.status = 'active'
      and (
        (cardinality(emails) > 0 and lower(a.email) = any (emails))
        or (
          cardinality(phones) > 0
          and case
            when d.digits ~ '^1[2-9][0-9]{9}$' then substr(d.digits, 2)
            when d.digits ~ '^[2-9][0-9]{9}$' then d.digits
            else ''
          end = any (phones)
        )
      );
  else
    select coalesce(jsonb_agg(jsonb_build_object(
      'id', a.id,
      'email', lower(a.email),
      'firstName', a.first_name,
      'lastName', a.last_name,
      'status', a.status,
      'phoneDigits', case
        when d.digits ~ '^1[2-9][0-9]{9}$' then substr(d.digits, 2)
        when d.digits ~ '^[2-9][0-9]{9}$' then d.digits
        else ''
      end
    )), '[]'::jsonb)
    into result
    from public.accounts a
    join auth.users u on u.id = a.id
    cross join lateral (
      select regexp_replace(coalesce(u.raw_user_meta_data ->> 'phone', ''), '[^0-9]', '', 'g') as digits
    ) d
    where a.status = 'active'
      and (
        (cardinality(emails) > 0 and lower(a.email) = any (emails))
        or (
          cardinality(phones) > 0
          and case
            when d.digits ~ '^1[2-9][0-9]{9}$' then substr(d.digits, 2)
            when d.digits ~ '^[2-9][0-9]{9}$' then d.digits
            else ''
          end = any (phones)
        )
      );
  end if;

  return coalesce(result, '[]'::jsonb);
end $$;

revoke all on function public.billing_user_contacts_json(text, text) from public, anon, authenticated;
grant execute on function public.billing_user_contacts_json(text, text) to service_role;

notify pgrst, 'reload schema';
commit;
