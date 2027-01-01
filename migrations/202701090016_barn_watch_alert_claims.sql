-- Barn Watch alert delivery claims. Additive. Not applied by deploy.
-- One row per barn/event/channel/recipient/round/attempt so two API processes
-- cannot send the same pair twice, while later call and SMS rounds can still send.
-- Until this file is applied, claims stay in process memory and do not span processes.

begin;

create table if not exists public.barn_watch_alert_claims (
  stable_id uuid not null,
  event_id uuid not null,
  channel text not null check (channel in ('in_app', 'push', 'sms', 'call', 'delivery')),
  recipient_user_id uuid not null,
  round integer not null default 0,
  attempt integer not null default 0,
  status text not null check (status in ('sending', 'sent', 'placed', 'failed')),
  claimed_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (stable_id, event_id, channel, recipient_user_id, round, attempt)
);

alter table public.barn_watch_alert_claims enable row level security;
revoke all on public.barn_watch_alert_claims from public, anon, authenticated;

drop function if exists public.barn_watch_claim_alert_pair(uuid, uuid, text, uuid);
drop function if exists public.barn_watch_finish_alert_pair(uuid, uuid, text, uuid, text);

create or replace function public.barn_watch_claim_alert_pair(
  p_stable uuid,
  p_event uuid,
  p_channel text,
  p_user uuid,
  p_round integer default 0,
  p_attempt integer default 0
) returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  claimed boolean := false;
begin
  insert into public.barn_watch_alert_claims (
    stable_id, event_id, channel, recipient_user_id, round, attempt, status, claimed_at, updated_at
  ) values (
    p_stable, p_event, p_channel, p_user, coalesce(p_round, 0), coalesce(p_attempt, 0), 'sending', now(), now()
  )
  on conflict (stable_id, event_id, channel, recipient_user_id, round, attempt)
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
  p_status text,
  p_round integer default 0,
  p_attempt integer default 0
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
     and round = coalesce(p_round, 0)
     and attempt = coalesce(p_attempt, 0)
     and status = 'sending';
  return found;
end
$$;

revoke all on function public.barn_watch_claim_alert_pair(uuid, uuid, text, uuid, integer, integer) from public, anon, authenticated;
revoke all on function public.barn_watch_finish_alert_pair(uuid, uuid, text, uuid, text, integer, integer) from public, anon, authenticated;
grant select, insert, update, delete on public.barn_watch_alert_claims to service_role;
grant execute on function public.barn_watch_claim_alert_pair(uuid, uuid, text, uuid, integer, integer) to service_role;
grant execute on function public.barn_watch_finish_alert_pair(uuid, uuid, text, uuid, text, integer, integer) to service_role;

notify pgrst, 'reload schema';

commit;
