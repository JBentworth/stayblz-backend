-- New feed posts are shareable. Existing rows are left exactly as they are.
-- Apply after 202612120002_public_post_sharing.sql. Safe to run again.
-- Not applied by this change.
--
-- A BEFORE INSERT trigger maps a followers audience to members, then sets shareable
-- on members and public posts. The check that forbids shareable on a followers row
-- stays in place. Automatic new-horse, race-result and horse-share inserts go through
-- this trigger, so they do not stay followers-only.
begin;

create or replace function public.community_post_force_shareable()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.visibility = 'followers' then
    new.visibility := 'members';
  end if;
  if new.visibility in ('members', 'public') then
    new.shareable := true;
  end if;
  return new;
end;
$$;

drop trigger if exists community_posts_force_shareable on public.community_posts;
create trigger community_posts_force_shareable
  before insert on public.community_posts
  for each row execute function public.community_post_force_shareable();

revoke all on function public.community_post_force_shareable() from public, anon, authenticated;
grant execute on function public.community_post_force_shareable() to service_role;

notify pgrst, 'reload schema';
commit;
