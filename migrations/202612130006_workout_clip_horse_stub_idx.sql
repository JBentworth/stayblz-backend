-- One read for a workout horse page, and an index on the clip pointer.
-- 202612130004 added workout_index_horse_id without an index.
-- Not applied until Jason approves this file.
begin;

create index if not exists workout_clip_horses_index_horse_idx
  on public.workout_clip_horses (workout_index_horse_id);

create or replace function public.workout_horse_page(p_horse uuid, p_viewer uuid)
returns jsonb
language sql
stable
as $$
  select jsonb_build_object(
    'id', h.id,
    'name', h.name,
    'breed', h.breed,
    'source', h.source,
    'status', h.status,
    'redirect_horse_id', h.redirect_horse_id,
    'follower_count', (select count(*)::int from public.workout_index_follows f where f.horse_id = h.id),
    'following', exists (
      select 1 from public.workout_index_follows f
      where f.horse_id = h.id and f.user_id = p_viewer
    ),
    'clips', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', clip.id,
        'title', clip.title,
        'credit', clip.credit,
        'date', clip.work_date,
        'time', clip.time_text,
        'horse_name', clip.horse_name,
        'storage_path', clip.storage_path,
        'poster_path', clip.poster_path,
        'youtube_id', clip.youtube_id,
        'source_url', clip.source_url,
        'match_status', clip.match_status,
        'owner_horse_id', clip.owner_horse_id
      ) order by clip.work_date desc nulls last, clip.title)
      from (
        select distinct on (c.id)
          c.id, c.title, c.credit, c.work_date, c.time_text, c.horse_name,
          c.storage_path, c.poster_path, c.youtube_id, c.source_url,
          l.match_status, l.owner_horse_id
        from public.workout_clip_horses l
        join public.workout_clips c on c.id = l.clip_id
        where l.workout_index_horse_id = h.id
          and c.hidden = false
        order by c.id, (l.match_status = 'suggested') desc
      ) clip
    ), '[]'::jsonb)
  )
  from public.workout_index_horses h
  where h.id = p_horse;
$$;

revoke all on function public.workout_horse_page(uuid, uuid) from public;
grant execute on function public.workout_horse_page(uuid, uuid) to service_role;

commit;
