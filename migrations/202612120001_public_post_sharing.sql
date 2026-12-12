-- Public sharing of community feed posts (customer acquisition).
-- Apply after 202612110005_stallion_roster_details.sql. Safe to run again.
-- Supabase project sxeienenawvnysnrtgyd.
--
-- A post stays inside Stayblz until the author publishes it outward:
--   * visibility 'public' (a new audience), or
--   * shareable = true on a post whose audience is already 'members'.
-- Followers-only posts cannot be shareable. Private and followers-only horses are
-- never included on the public page. Draft and hidden stallions are never included.
-- The public read returns only the fields in community_public_post: no email, no
-- stable or farm contact, no billing, no horse location/trainer/earnings, no image paths.
--
-- Signup attribution (referral_ref + utm_*) is copied once, inside ensure_account,
-- and only when the ref is still an active member or a publicly shareable post.
begin;

-- ---------- Posts the author has opened to the outside ----------

alter table public.community_posts add column if not exists shareable boolean not null default false;
alter table public.community_posts add column if not exists stallion_id uuid references public.stallions(id) on delete set null;

alter table public.community_posts drop constraint if exists community_posts_visibility_check;
alter table public.community_posts add constraint community_posts_visibility_check
  check (visibility in ('members', 'followers', 'public'));

alter table public.community_posts drop constraint if exists community_posts_shareable_check;
alter table public.community_posts add constraint community_posts_shareable_check
  check (not shareable or visibility in ('members', 'public'));

create index if not exists community_posts_stallion_idx on public.community_posts (stallion_id) where stallion_id is not null;

-- ---------- Share counts ----------

create table if not exists public.community_post_shares (
  id uuid primary key default gen_random_uuid(),
  post_id uuid not null references public.community_posts(id) on delete cascade,
  network text not null check (network in (
    'facebook', 'instagram', 'x', 'tiktok', 'threads', 'linkedin', 'whatsapp', 'copy', 'other'
  )),
  created_at timestamptz not null default now()
);
create index if not exists community_post_shares_post_idx on public.community_post_shares (post_id, created_at desc);

alter table public.community_post_shares enable row level security;
revoke all on public.community_post_shares from public, anon, authenticated;
grant select, insert, update, delete on public.community_post_shares to service_role;

-- ---------- Signup attribution (one row per new account; never updated later) ----------

alter table public.accounts add column if not exists referral_ref uuid;
alter table public.accounts add column if not exists referral_kind text;
alter table public.accounts add column if not exists utm_source text not null default '';
alter table public.accounts add column if not exists utm_medium text not null default '';
alter table public.accounts add column if not exists utm_campaign text not null default '';

alter table public.accounts drop constraint if exists accounts_referral_kind_check;
alter table public.accounts add constraint accounts_referral_kind_check
  check (referral_kind is null or referral_kind in ('user', 'post'));
alter table public.accounts drop constraint if exists accounts_referral_pair_check;
alter table public.accounts add constraint accounts_referral_pair_check
  check ((referral_ref is null and referral_kind is null) or (referral_ref is not null and referral_kind is not null));
alter table public.accounts drop constraint if exists accounts_utm_source_check;
alter table public.accounts add constraint accounts_utm_source_check
  check (utm_source ~ '^[A-Za-z0-9._~-]{0,80}$');
alter table public.accounts drop constraint if exists accounts_utm_medium_check;
alter table public.accounts add constraint accounts_utm_medium_check
  check (utm_medium ~ '^[A-Za-z0-9._~-]{0,80}$');
alter table public.accounts drop constraint if exists accounts_utm_campaign_check;
alter table public.accounts add constraint accounts_utm_campaign_check
  check (utm_campaign ~ '^[A-Za-z0-9._~-]{0,120}$');

create index if not exists accounts_referral_idx on public.accounts (referral_kind, created_at desc) where referral_ref is not null;

-- ---------- Who may see a post inside Stayblz (public audience included) ----------

create or replace function public.community_visible(p_viewer uuid, p_owner uuid, p_level text)
returns boolean language sql stable security definer set search_path = '' as $$
  select p_viewer = p_owner
    or p_level = 'members'
    or p_level = 'public'
    or (p_level = 'followers' and exists (
      select 1 from public.community_follows f where f.follower_id = p_viewer and f.followee_id = p_owner
    ))
$$;

-- Thoroughbred and Quarter Horse only, as the short codes the public page uses.
create or replace function public.community_public_breed(p text) returns text
language sql immutable set search_path = '' as $$
  select case lower(btrim(coalesce(p, '')))
    when 'tb' then 'TB'
    when 'thoroughbred' then 'TB'
    when 'thoroughbreds' then 'TB'
    when 'qh' then 'QH'
    when 'quarter horse' then 'QH'
    when 'quarter_horse' then 'QH'
    when 'quarterhorse' then 'QH'
    when 'american quarter horse' then 'QH'
    when 'aqha' then 'QH'
    else null
  end
$$;

-- True only for an active author's post that is already public, or members + shareable.
create or replace function public.community_post_is_public(p_id uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1
    from public.community_posts p
    join public.accounts a on a.id = p.author_id and a.status = 'active'
    where p.id = p_id
      and (p.visibility = 'public' or (p.shareable and p.visibility = 'members'))
  )
$$;

-- The public page. Null when the post is missing, followers-only, members-only without
-- shareable, or the author is not active. Horse and stallion are null unless they are
-- themselves public and TB or QH.
create or replace function public.community_public_post(p_id uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select case when not public.community_post_is_public(p_id) then null else (
    select jsonb_build_object(
      'id', p.id,
      'author', jsonb_build_object(
        'name', coalesce(nullif(btrim(coalesce(a.first_name, '') || ' ' || coalesce(a.last_name, '')), ''), 'Stayblz member'),
        'type', case
          when exists (select 1 from public.stallion_farms f where f.owner_id = a.id) then 'farm'
          when exists (select 1 from public.member_stables s where s.owner_id = a.id) then 'stable'
          else 'user' end,
        'hasAvatar', exists (select 1 from public.account_avatars av where av.account_id = a.id)
      ),
      'text', p.body,
      'images', coalesce((
        select jsonb_agg(jsonb_build_object('id', i.id, 'width', i.width, 'height', i.height) order by i.position, i.created_at)
        from public.community_post_images i where i.post_id = p.id
      ), '[]'::jsonb),
      'horse', (
        select jsonb_build_object('id', h.id, 'name', h.name, 'breed', b.breed)
        from public.owner_horses h
        cross join lateral (select public.community_public_breed(h.breed) as breed) b
        where h.id = p.horse_id
          and b.breed is not null
          and public.community_horse_level(h.visibility, h.owner_id) = 'members'
      ),
      'stallion', (
        select jsonb_build_object('id', st.id, 'name', st.name, 'breed', b.breed)
        from public.stallions st
        cross join lateral (select public.community_public_breed(st.breed) as breed) b
        where st.id = p.stallion_id and st.status = 'published' and b.breed is not null
      ),
      'created_at', p.created_at,
      'counts', jsonb_build_object(
        'likes', (select count(*) from public.community_likes l where l.post_id = p.id),
        'comments', (select count(*) from public.community_comments c where c.post_id = p.id),
        'shares', (select count(*) from public.community_post_shares sh where sh.post_id = p.id)
      )
    )
    from public.community_posts p
    join public.accounts a on a.id = p.author_id and a.status = 'active'
    where p.id = p_id
  ) end
$$;

-- Server-only file address for a public post's picture or the author's avatar.
-- Returns null unless the post itself is public. The path is never sent to browsers.
create or replace function public.community_public_asset(p_post uuid, p_kind text, p_image uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select case
    when not public.community_post_is_public(p_post) then null
    when p_kind = 'avatar' then (
      select jsonb_build_object('path', av.path, 'contentType', av.content_type)
      from public.community_posts p
      join public.account_avatars av on av.account_id = p.author_id
      where p.id = p_post
    )
    when p_kind = 'image' then (
      select jsonb_build_object('path', i.path, 'contentType', i.content_type)
      from public.community_post_images i
      where i.id = p_image and i.post_id = p_post
    )
    else null
  end
$$;

-- One share tap. Null when the post is not public (nothing is inserted).
create or replace function public.community_record_share(p_post uuid, p_network text) returns integer
language plpgsql security definer set search_path = '' as $$
declare n integer;
begin
  if p_network not in ('facebook', 'instagram', 'x', 'tiktok', 'threads', 'linkedin', 'whatsapp', 'copy', 'other') then
    raise exception 'bad_network';
  end if;
  if not public.community_post_is_public(p_post) then return null; end if;
  insert into public.community_post_shares (post_id, network) values (p_post, p_network);
  select count(*)::int into n from public.community_post_shares where post_id = p_post;
  return n;
end $$;

-- ---------- In-app feed: shareable flag and a published stallion card ----------

create or replace function public.community_feed(
  p_viewer uuid, p_scope text, p_target uuid,
  p_before_time timestamptz, p_before_id uuid, p_after timestamptz, p_limit int
)
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(to_jsonb(x) order by x.created_at desc, x.id desc), '[]'::jsonb)
  from (
    select
      p.id, p.kind, p.body, p.visibility, p.shareable, p.created_at, p.edited_at,
      case when coalesce(cp.show_earnings, true) or p.author_id = p_viewer
        then p.result else p.result - 'earningsCents' end as result,
      (p.author_id = p_viewer) as mine,
      jsonb_build_object(
        'id', a.id,
        'name', coalesce(nullif(btrim(coalesce(a.first_name, '') || ' ' || coalesce(a.last_name, '')), ''), 'Stayblz member'),
        'headline', coalesce(cp.headline, '')
      ) as author,
      case
        when h.id is not null
         and public.community_visible(p_viewer, h.owner_id, public.community_horse_level(h.visibility, h.owner_id))
        then jsonb_build_object(
          'id', h.id, 'name', h.name, 'breed', h.breed, 'status', h.status,
          'coverImageId', h.cover_image_id,
          'media', coalesce((
            select jsonb_agg(jsonb_build_object('id', m.id, 'kind', m.kind, 'width', m.width, 'height', m.height,
                                                'hasPoster', m.poster_path is not null) order by m.ord)
            from (
              select hi.*, row_number() over (
                order by (hi.id = h.cover_image_id) desc, hi.position, hi.created_at) as ord
              from public.owner_horse_images hi where hi.horse_id = h.id
            ) m where m.ord <= 5
          ), '[]'::jsonb),
          'mediaCount', (select count(*) from public.owner_horse_images hi where hi.horse_id = h.id)::int
        )
      end as horse,
      case
        when st.id is not null and st.status = 'published'
        then jsonb_build_object('id', st.id, 'name', st.name, 'breed', st.breed)
      end as stallion,
      coalesce((
        select jsonb_agg(jsonb_build_object('id', i.id, 'width', i.width, 'height', i.height)
                         order by i.position, i.created_at)
        from public.community_post_images i where i.post_id = p.id
      ), '[]'::jsonb) as images,
      (select count(*) from public.community_likes l where l.post_id = p.id)::int as likes,
      exists (select 1 from public.community_likes l where l.post_id = p.id and l.user_id = p_viewer) as liked,
      (select count(*) from public.community_comments c where c.post_id = p.id)::int as comments
    from public.community_posts p
    join public.accounts a on a.id = p.author_id and a.status = 'active'
    left join public.community_profiles cp on cp.user_id = p.author_id
    left join public.owner_horses h on h.id = p.horse_id
    left join public.stallions st on st.id = p.stallion_id
    where public.community_visible(p_viewer, p.author_id, p.visibility)
      and (p_scope <> 'following' or p.author_id = p_viewer or exists (
        select 1 from public.community_follows f where f.follower_id = p_viewer and f.followee_id = p.author_id))
      and (p_scope <> 'author' or p.author_id = p_target)
      and (p_scope <> 'post' or p.id = p_target)
      and (p_scope <> 'horse' or (
        p.horse_id = p_target and h.id is not null
        and public.community_visible(p_viewer, h.owner_id, public.community_horse_level(h.visibility, h.owner_id))))
      and (p_before_time is null or (p.created_at, p.id) < (p_before_time, coalesce(p_before_id, 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid)))
      and (p_after is null or p.created_at > p_after)
    order by p.created_at desc, p.id desc
    limit greatest(1, least(coalesce(p_limit, 20), 51))
  ) x
$$;

-- ---------- New accounts keep a verified referral, once ----------

create or replace function public.ensure_account(p_user uuid) returns public.accounts
language plpgsql security definer set search_path = '' as $$
declare result public.accounts; created integer; meta jsonb; roles text[];
  ref uuid; kind text; src text; med text; camp text;
begin
  select * into result from public.accounts where id = p_user;
  if found then return result; end if;
  select coalesce(u.raw_user_meta_data, '{}'::jsonb) into meta from auth.users u where u.id = p_user;
  select coalesce(array_agg(distinct r), '{}') into roles
  from jsonb_array_elements_text(case when jsonb_typeof(meta -> 'community_roles') = 'array' then meta -> 'community_roles' else '[]'::jsonb end) r
  where r = any (public.stayblz_community_roles()) and r is distinct from meta ->> 'racing_role';

  ref := null;
  kind := null;
  if meta ->> 'referral_kind' in ('user', 'post')
     and coalesce(meta ->> 'referral_ref', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     and (meta ->> 'referral_ref')::uuid is distinct from p_user
  then
    if meta ->> 'referral_kind' = 'post' and public.community_post_is_public((meta ->> 'referral_ref')::uuid) then
      ref := (meta ->> 'referral_ref')::uuid;
      kind := 'post';
    elsif meta ->> 'referral_kind' = 'user' and exists (
      select 1 from public.accounts a where a.id = (meta ->> 'referral_ref')::uuid and a.status = 'active'
    ) then
      ref := (meta ->> 'referral_ref')::uuid;
      kind := 'user';
    end if;
  end if;
  src := case when coalesce(meta ->> 'utm_source', '') ~ '^[A-Za-z0-9._~-]{1,80}$' then meta ->> 'utm_source' else '' end;
  med := case when coalesce(meta ->> 'utm_medium', '') ~ '^[A-Za-z0-9._~-]{1,80}$' then meta ->> 'utm_medium' else '' end;
  camp := case when coalesce(meta ->> 'utm_campaign', '') ~ '^[A-Za-z0-9._~-]{1,120}$' then meta ->> 'utm_campaign' else '' end;

  insert into public.accounts (id, email, first_name, last_name, country, racing_role, community_roles,
    organisation, city, terms_version, terms_accepted_at, marketing_opt_in,
    referral_ref, referral_kind, utm_source, utm_medium, utm_campaign)
  select u.id,
    left(lower(coalesce(u.email, '')), 254),
    left(btrim(regexp_replace(coalesce(meta ->> 'first_name', ''), '[[:cntrl:]<>]', '', 'g')), 60),
    left(btrim(regexp_replace(coalesce(meta ->> 'last_name', ''), '[[:cntrl:]<>]', '', 'g')), 60),
    case when coalesce(meta ->> 'country', '') ~ '^[A-Z]{2}$' then meta ->> 'country' else '' end,
    case when meta ->> 'racing_role' = any (public.stayblz_community_roles()) then meta ->> 'racing_role' else '' end,
    roles[1:3],
    left(btrim(regexp_replace(coalesce(meta ->> 'organisation', ''), '[[:cntrl:]<>]', '', 'g')), 100),
    left(btrim(regexp_replace(coalesce(meta ->> 'city', ''), '[[:cntrl:]<>]', '', 'g')), 80),
    left(coalesce(meta ->> 'terms_version', ''), 20),
    case when coalesce(meta ->> 'terms_accepted_at', '') ~ '^\d{4}-\d{2}-\d{2}T'
      then (meta ->> 'terms_accepted_at')::timestamptz end,
    coalesce(meta ->> 'marketing_opt_in', '') = 'true',
    ref, kind, src, med, camp
  from auth.users u where u.id = p_user
  on conflict (id) do nothing;
  get diagnostics created = row_count;
  select * into result from public.accounts where id = p_user;
  if not found then raise exception 'unknown_account'; end if;
  if created > 0 then
    insert into public.account_events (account_id, actor_id, event, detail)
    values (p_user, p_user, 'account.created', jsonb_build_object('termsVersion', result.terms_version));
  end if;
  return result;
end $$;

revoke all on function public.community_public_breed(text),
  public.community_post_is_public(uuid),
  public.community_public_post(uuid),
  public.community_public_asset(uuid, text, uuid),
  public.community_record_share(uuid, text)
  from public, anon, authenticated;
grant execute on function public.community_public_breed(text),
  public.community_post_is_public(uuid),
  public.community_public_post(uuid),
  public.community_public_asset(uuid, text, uuid),
  public.community_record_share(uuid, text)
  to service_role;

notify pgrst, 'reload schema';
commit;
