-- Dashboard growth: horse-follow prompts, the weekly racing digest, visit/checklist state, and public horse shares.
-- Apply after 202612260011_auction_house_contacts.sql. Safe to re-run; adds, never removes existing rows.
-- Not applied by opening the pull request. The API answers without these tables (empty defaults, one log line).
--
-- horse_discovery receipts are the 24-hour cap and the per-horse dedupe, stored here so a restart cannot send twice.
-- weekly_digest_sends is one row per member per ISO week.
-- member_dashboard is last_seen_at and whether the checklist was dismissed.
-- horse_shares counts a public share. The sharer is set only when a signed-in member records it.
-- Bell and Web Push only. No SMS, and no rows for a barn's private clients.

begin;

insert into public.notification_categories (key, label, description, sort, default_level, min_level, own_switches, audience) values
  ('horse_discovery', 'Horse follow prompts',
   'A prompt when another member follows a horse you do not, so you can follow it in one tap. In the app and on your phone. Never a text.',
   125, 'all', 'off', false, 'everyone'),
  ('weekly_racing_digest', 'Your racing week',
   'A Monday summary of real entries, results, and stakes or auction dates for horses you follow. Off until you turn it on.',
   128, 'off', 'off', false, 'everyone')
on conflict (key) do update set label = excluded.label, description = excluded.description, sort = excluded.sort,
  default_level = excluded.default_level, min_level = excluded.min_level, own_switches = excluded.own_switches,
  audience = excluded.audience;

insert into public.notification_kinds (kind, category, legacy) values
  ('horse_discovery', 'horse_discovery', false),
  ('weekly_racing_digest', 'weekly_racing_digest', false)
on conflict (kind) do update set category = excluded.category, legacy = excluded.legacy;

create table if not exists public.member_dashboard (
  user_id uuid primary key references public.accounts(id) on delete cascade,
  last_seen_at timestamptz,
  checklist_dismissed_at timestamptz,
  updated_at timestamptz not null default now()
);

-- One row per person per horse, ever. sent_at is also the 24-hour cap across every horse.
create table if not exists public.horse_discovery_receipts (
  user_id uuid not null references public.accounts(id) on delete cascade,
  horse_ref text not null check (char_length(horse_ref) between 1 and 160),
  sent_at timestamptz not null default now(),
  primary key (user_id, horse_ref)
);
create index if not exists horse_discovery_receipts_recent
  on public.horse_discovery_receipts (user_id, sent_at desc);

create table if not exists public.weekly_digest_sends (
  user_id uuid not null references public.accounts(id) on delete cascade,
  week_ref text not null check (week_ref ~ '^weekly-digest:[0-9]{4}-W[0-9]{2}$'),
  sent_at timestamptz not null default now(),
  primary key (user_id, week_ref)
);

create table if not exists public.horse_shares (
  id uuid primary key default gen_random_uuid(),
  horse_key text not null check (char_length(horse_key) between 1 and 160),
  network text not null check (network in (
    'facebook', 'instagram', 'x', 'tiktok', 'threads', 'linkedin', 'whatsapp', 'copy', 'other'
  )),
  sharer_id uuid references public.accounts(id) on delete set null,
  created_at timestamptz not null default now()
);
create index if not exists horse_shares_key_idx on public.horse_shares (horse_key, created_at desc);
create index if not exists horse_shares_sharer_idx on public.horse_shares (sharer_id, created_at desc)
  where sharer_id is not null;

-- Claims the next opted-in members who have not been prompted for this horse and have not had any
-- discovery prompt in the last 24 hours. The insert is the lock: a restart sees the row and does not send again.
create or replace function public.horse_discovery_claim(
  p_actor uuid,
  p_horse_ref text,
  p_racing uuid,
  p_community uuid,
  p_watch uuid,
  p_formfav text,
  p_limit integer
) returns uuid[]
language plpgsql security definer set search_path = '' as $$
declare ids uuid[];
begin
  if p_horse_ref is null or p_horse_ref !~ '^horse-discovery:' or char_length(p_horse_ref) > 160 then
    return '{}';
  end if;
  with picked as (
    select a.id
    from public.accounts a
    left join public.notification_settings s on s.user_id = a.id
    where a.status = 'active'
      and a.id is distinct from p_actor
      and public.notification_level(coalesce(s.categories, '{}'::jsonb), 'horse_discovery') <> 'off'
      and not exists (
        select 1 from public.horse_discovery_receipts r
        where r.user_id = a.id and r.sent_at > now() - interval '24 hours')
      and not exists (
        select 1 from public.horse_discovery_receipts r
        where r.user_id = a.id and r.horse_ref = p_horse_ref)
      and not exists (
        select 1 from public.chat_alerts x
        where x.user_id = a.id and x.kind = 'horse_discovery' and x.ref = p_horse_ref)
      and (p_racing is null or not exists (
        select 1 from public.racing_follows f
        where f.user_id = a.id and f.kind = 'horse' and f.horse_id = p_racing))
      and (p_racing is null or not exists (
        select 1 from public.virtual_horses v
        where v.racing_horse_id = p_racing
          and (v.user_id = a.id or exists (
            select 1 from public.stable_memberships sm
            where sm.stable_id = v.stable_id and sm.user_id = a.id))))
      and (p_community is null or not exists (
        select 1 from public.virtual_horses v
        where v.community_horse_id = p_community
          and (v.user_id = a.id or exists (
            select 1 from public.stable_memberships sm
            where sm.stable_id = v.stable_id and sm.user_id = a.id))))
      and (p_community is null or not exists (
        select 1 from public.owner_horses h where h.id = p_community and h.owner_id = a.id))
      and (p_community is null or not exists (
        select 1 from public.owner_horse_members m
        where m.horse_id = p_community and m.account_id = a.id and m.status = 'accepted'))
      and (p_watch is null or not exists (
        select 1 from public.member_watchlist w where w.user_id = a.id and w.record_id = p_watch))
      and (coalesce(p_formfav, '') = '' or not exists (
        select 1 from public.virtual_horses v
        where v.formfav_key = p_formfav
          and (v.user_id = a.id or exists (
            select 1 from public.stable_memberships sm
            where sm.stable_id = v.stable_id and sm.user_id = a.id))))
      and (coalesce(p_formfav, '') = '' or not exists (
        select 1 from public.owner_horses h where h.formfav_key = p_formfav and h.owner_id = a.id))
    order by a.created_at
    limit least(greatest(coalesce(p_limit, 40), 1), 80)
  ),
  saved as (
    insert into public.horse_discovery_receipts (user_id, horse_ref)
    select id, p_horse_ref from picked
    on conflict do nothing
    returning user_id
  )
  select coalesce(array_agg(user_id), '{}') into ids from saved;
  return ids;
end $$;

-- Members who turned "Your racing week" on and have not been sent this ISO week.
create or replace function public.weekly_digest_due(p_week text, p_limit integer) returns uuid[]
language sql stable security definer set search_path = '' as $$
  select coalesce(array_agg(id), '{}') from (
    select a.id
    from public.accounts a
    left join public.notification_settings s on s.user_id = a.id
    where a.status = 'active'
      and p_week ~ '^weekly-digest:[0-9]{4}-W[0-9]{2}$'
      and public.notification_level(coalesce(s.categories, '{}'::jsonb), 'weekly_racing_digest') <> 'off'
      and not exists (
        select 1 from public.weekly_digest_sends w where w.user_id = a.id and w.week_ref = p_week)
    order by a.created_at
    limit least(greatest(coalesce(p_limit, 40), 1), 100)
  ) q
$$;

do $$ declare t text; begin
  foreach t in array array['member_dashboard', 'horse_discovery_receipts', 'weekly_digest_sends', 'horse_shares'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
  end loop;
end $$;

do $$ declare f text; begin
  foreach f in array array[
    'horse_discovery_claim(uuid, text, uuid, uuid, uuid, text, integer)',
    'weekly_digest_due(text, integer)'
  ] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end $$;

notify pgrst, 'reload schema';
commit;
