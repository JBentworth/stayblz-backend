-- Stayblz Chat: bigger files and slide decks (2026-12-09).
-- QA couldn't send PowerPoint decks or AI-written reports: PowerPoint (.ppt/.pptx) and Markdown (.md) weren't on the
-- list, and files were capped at 25 MB. Files now go up to 100 MB (the API streams them to Cloudflare R2; on Supabase
-- Storage the API still stops at 4 MB). Same checks otherwise: the path must sit in this chat's folder, a short name,
-- an allowed type. Keep in step with ALLOWED_TYPES / MAX_R2_FILE_BYTES in src/lib/chatStorage.ts and the frontend's
-- components/messenger/files.ts.
-- `create or replace` keeps the function's owner and grants (service role only, set in 202611170001_chat_v3.sql);
-- the loop below re-applies them anyway.

create or replace function public.chat_attachment_ok(p_kind text, p_conversation uuid, a jsonb) returns boolean
language sql immutable set search_path = '' as $$
  select a is null or (
    jsonb_typeof(a) = 'object'
    and a ->> 'path' like p_kind || '/' || coalesce(p_conversation::text, '%') || '/%'
    and length(coalesce(a ->> 'name', '')) between 1 and 120
    and (a ->> 'size') ~ '^[0-9]{1,9}$' and (a ->> 'size')::bigint between 1 and 104857600
    and (a ->> 'duration' is null or ((a ->> 'duration') ~ '^[0-9]{1,4}$' and (a ->> 'duration')::integer between 1 and 3600))
    and a ->> 'type' in ('image/jpeg', 'image/png', 'image/webp', 'image/gif', 'application/pdf', 'text/plain', 'text/csv',
      'text/markdown',
      'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/vnd.ms-powerpoint', 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      'audio/webm', 'audio/ogg', 'audio/mp4', 'audio/mpeg',
      'video/mp4', 'video/quicktime', 'video/webm'))
$$;

do $$ declare f record; begin
  for f in select p.oid::regprocedure as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'public' and p.proname = 'chat_attachment_ok' loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    execute format('grant execute on function %s to service_role', f.sig);
  end loop;
end $$;

notify pgrst, 'reload schema';
