-- Removes only the single-race replay channels added by
-- 202612290002_single_race_replay_channels.sql. Stored clips stay.
-- Apply only after this API is no longer deployed, and only with approval.

begin;

delete from public.youtube_channels
 where channel_id in (
   'UCTfeLVhKhulmCkbseRLggoQ',
   'UCNhciVK31Coupj7VpFrQSZA',
   'UCzU39Vjjyv2_SXipboFPAsQ',
   'UC283mFZQdF5R1N3-XErLcNg',
   'UCe3xqxd95jp8W6m_O93L-hg',
   'UC7NsS9H61hQ51JLeaHHeivA',
   'UCZPwm5nBXbeRLYA5QB1OZaQ'
 );

notify pgrst, 'reload schema';
commit;
