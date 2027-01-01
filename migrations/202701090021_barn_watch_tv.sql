-- Barn Watch TV pairing codes and revocable read-only TV sessions.
-- Additive. Not applied by deploy. Merging db/apply-requests/202701090021_barn_watch_tv.apply
-- runs Apply migration. Until this file is applied, TV endpoints return 503.

begin;

create table if not exists public.barn_watch_tv_sessions (
  id uuid primary key default gen_random_uuid(),
  barn_id uuid not null,
  name text not null,
  token_hash text not null unique,
  scope text not null default 'barn_watch:tv:read' check (scope = 'barn_watch:tv:read'),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  last_seen_at timestamptz,
  revoked_at timestamptz
);

create index if not exists barn_watch_tv_sessions_barn_idx
  on public.barn_watch_tv_sessions (barn_id, created_at desc);

create table if not exists public.barn_watch_tv_pairings (
  id uuid primary key default gen_random_uuid(),
  code_hash text not null unique,
  claim_secret_hash text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  approved_barn_id uuid,
  approved_by uuid,
  name text,
  claimed_at timestamptz,
  session_id uuid,
  failed_attempts integer not null default 0
);

create index if not exists barn_watch_tv_pairings_expires_idx
  on public.barn_watch_tv_pairings (expires_at);
create index if not exists barn_watch_tv_pairings_approved_idx
  on public.barn_watch_tv_pairings (approved_barn_id, claimed_at);

alter table public.barn_watch_tv_sessions enable row level security;
alter table public.barn_watch_tv_pairings enable row level security;
revoke all on public.barn_watch_tv_sessions from public, anon, authenticated;
revoke all on public.barn_watch_tv_pairings from public, anon, authenticated;
grant select, insert, update, delete on public.barn_watch_tv_sessions to service_role;
grant select, insert, update, delete on public.barn_watch_tv_pairings to service_role;

create or replace function public.barn_watch_tv_lock_barn(p_barn_id uuid) returns void
language plpgsql
as $$
begin
  perform pg_advisory_xact_lock(hashtext('barn_watch_tv:' || p_barn_id::text));
end;
$$;

create or replace function public.barn_watch_tv_active_count(p_barn_id uuid) returns integer
language sql
as $$
  select count(*)::integer
  from public.barn_watch_tv_sessions
  where barn_id = p_barn_id
    and revoked_at is null
    and expires_at > now();
$$;

create or replace function public.barn_watch_tv_claim_pairing(
  p_pairing_id uuid,
  p_claim_secret_hash text,
  p_token_hash text,
  p_session_id uuid,
  p_expires_at timestamptz
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  pairing public.barn_watch_tv_pairings%rowtype;
  session_row public.barn_watch_tv_sessions%rowtype;
begin
  select * into pairing
  from public.barn_watch_tv_pairings
  where id = p_pairing_id
  for update;

  if not found then
    return jsonb_build_object('status', 'missing');
  end if;
  if pairing.claim_secret_hash is distinct from p_claim_secret_hash then
    return jsonb_build_object('status', 'missing');
  end if;
  if pairing.claimed_at is not null then
    return jsonb_build_object('status', 'used');
  end if;
  if pairing.expires_at <= now() then
    return jsonb_build_object('status', 'expired');
  end if;
  if pairing.approved_barn_id is null or pairing.approved_by is null then
    return jsonb_build_object('status', 'pending');
  end if;

  perform public.barn_watch_tv_lock_barn(pairing.approved_barn_id);
  if public.barn_watch_tv_active_count(pairing.approved_barn_id) >= 5 then
    return jsonb_build_object('status', 'limit');
  end if;

  insert into public.barn_watch_tv_sessions (
    id, barn_id, name, token_hash, scope, created_by, created_at, expires_at, last_seen_at
  ) values (
    p_session_id,
    pairing.approved_barn_id,
    coalesce(nullif(btrim(pairing.name), ''), 'Barn TV'),
    p_token_hash,
    'barn_watch:tv:read',
    pairing.approved_by,
    now(),
    p_expires_at,
    now()
  )
  returning * into session_row;

  update public.barn_watch_tv_pairings
  set claimed_at = now(),
      session_id = session_row.id
  where id = pairing.id
    and claimed_at is null;

  if not found then
    delete from public.barn_watch_tv_sessions where id = session_row.id;
    return jsonb_build_object('status', 'used');
  end if;

  return jsonb_build_object(
    'status', 'claimed',
    'session', jsonb_build_object(
      'id', session_row.id,
      'barn_id', session_row.barn_id,
      'name', session_row.name,
      'created_by', session_row.created_by,
      'created_at', session_row.created_at,
      'expires_at', session_row.expires_at
    )
  );
end;
$$;

create or replace function public.barn_watch_tv_create_session(
  p_session_id uuid,
  p_barn_id uuid,
  p_name text,
  p_token_hash text,
  p_created_by uuid,
  p_expires_at timestamptz
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  session_row public.barn_watch_tv_sessions%rowtype;
begin
  perform public.barn_watch_tv_lock_barn(p_barn_id);
  if public.barn_watch_tv_active_count(p_barn_id) >= 5 then
    return jsonb_build_object('status', 'limit');
  end if;

  insert into public.barn_watch_tv_sessions (
    id, barn_id, name, token_hash, scope, created_by, created_at, expires_at, last_seen_at
  ) values (
    p_session_id,
    p_barn_id,
    coalesce(nullif(btrim(p_name), ''), 'Barn TV'),
    p_token_hash,
    'barn_watch:tv:read',
    p_created_by,
    now(),
    p_expires_at,
    now()
  )
  returning * into session_row;

  return jsonb_build_object(
    'status', 'created',
    'session', jsonb_build_object(
      'id', session_row.id,
      'barn_id', session_row.barn_id,
      'name', session_row.name,
      'created_by', session_row.created_by,
      'created_at', session_row.created_at,
      'expires_at', session_row.expires_at,
      'last_seen_at', session_row.last_seen_at,
      'token_hash', session_row.token_hash,
      'scope', session_row.scope
    )
  );
end;
$$;

revoke all on function public.barn_watch_tv_lock_barn(uuid) from public, anon, authenticated;
revoke all on function public.barn_watch_tv_active_count(uuid) from public, anon, authenticated;
revoke all on function public.barn_watch_tv_claim_pairing(uuid, text, text, uuid, timestamptz) from public, anon, authenticated;
revoke all on function public.barn_watch_tv_create_session(uuid, uuid, text, text, uuid, timestamptz) from public, anon, authenticated;
grant execute on function public.barn_watch_tv_lock_barn(uuid) to service_role;
grant execute on function public.barn_watch_tv_active_count(uuid) to service_role;
grant execute on function public.barn_watch_tv_claim_pairing(uuid, text, text, uuid, timestamptz) to service_role;
grant execute on function public.barn_watch_tv_create_session(uuid, uuid, text, text, uuid, timestamptz) to service_role;

notify pgrst, 'reload schema';

commit;
