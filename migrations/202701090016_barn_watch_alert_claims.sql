-- Barn Watch alert delivery claims. Additive. Not applied by deploy.
-- One row per barn/event/channel/recipient so two API processes cannot send the same pair twice.
-- Until this file is applied, claims stay in process memory and do not span processes.

begin;

create table if not exists public.barn_watch_alert_claims (
  stable_id uuid not null,
  event_id uuid not null,
  channel text not null check (channel in ('in_app', 'push', 'sms', 'call', 'delivery')),
  recipient_user_id uuid not null,
  status text not null check (status in ('sending', 'sent', 'placed', 'failed')),
  claimed_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (stable_id, event_id, channel, recipient_user_id)
);

alter table public.barn_watch_alert_claims enable row level security;
revoke all on public.barn_watch_alert_claims from public, anon, authenticated;

create or replace function public.barn_watch_claim_alert_pair(
  p_stable uuid,
  p_event uuid,
  p_channel text,
  p_user uuid
) returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  claimed boolean := false;
begin
  insert into public.barn_watch_alert_claims (
    stable_id, event_id, channel, recipient_user_id, status, claimed_at, updated_at
  ) values (
    p_stable, p_event, p_channel, p_user, 'sending', now(), now()
  )
  on conflict (stable_id, event_id, channel, recipient_user_id)
  do update set
    status = 'sending',
    claimed_at = now(),
    updated_at = now()
  where public.barn_watch_alert_claims.status = 'failed'
     or (
       public.barn_watch_alert_claims.status = 'sending'
       and public.barn_watch_alert_claims.claimed_at < now() - interval '2 minutes'
     )
  returning true into claimed;
  return coalesce(claimed, false);
end
$$;

create or replace function public.barn_watch_finish_alert_pair(
  p_stable uuid,
  p_event uuid,
  p_channel text,
  p_user uuid,
  p_status text
) returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_status not in ('sent', 'placed', 'failed') then
    return false;
  end if;
  update public.barn_watch_alert_claims
     set status = p_status,
         updated_at = now()
   where stable_id = p_stable
     and event_id = p_event
     and channel = p_channel
     and recipient_user_id = p_user
     and status = 'sending';
  return found;
end
$$;

revoke all on function public.barn_watch_claim_alert_pair(uuid, uuid, text, uuid) from public, anon, authenticated;
revoke all on function public.barn_watch_finish_alert_pair(uuid, uuid, text, uuid, text) from public, anon, authenticated;
grant select, insert, update, delete on public.barn_watch_alert_claims to service_role;
grant execute on function public.barn_watch_claim_alert_pair(uuid, uuid, text, uuid) to service_role;
grant execute on function public.barn_watch_finish_alert_pair(uuid, uuid, text, uuid, text) to service_role;

notify pgrst, 'reload schema';

commit;
