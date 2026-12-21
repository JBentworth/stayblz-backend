-- Removes only the three official replay channels added by
-- 202612290001_official_replay_channels.sql. Stored clips stay.
-- Apply only after this API is no longer deployed, and only with approval.

begin;

delete from public.youtube_channels
 where channel_id in (
   'UCzU39Vjjyv2_SXipboFPAsQ',
   'UCNhciVK31Coupj7VpFrQSZA',
   'UCTfeLVhKhulmCkbseRLggoQ'
 );

notify pgrst, 'reload schema';
commit;
