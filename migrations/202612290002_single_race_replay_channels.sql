-- Official track channels that upload one video per race.
-- Belterra Park, Thistledown, Los Alamitos, Tampa Bay Downs, Gulfstream Park,
-- Del Mar, and Maryland Racing. Mahoning Valley is not added: its replays stay
-- on the track's own player. Additive only. Does not fetch videos by itself.

begin;

insert into public.youtube_channels (channel_id, name, category, uploads_playlist_id, embed_ok) values
  ('UCTfeLVhKhulmCkbseRLggoQ', 'Belterra Park', 'races', 'UUTfeLVhKhulmCkbseRLggoQ', true),
  ('UCNhciVK31Coupj7VpFrQSZA', 'Thistledown', 'races', 'UUNhciVK31Coupj7VpFrQSZA', true),
  ('UCzU39Vjjyv2_SXipboFPAsQ', 'Los Alamitos Race Course', 'races', 'UUzU39Vjjyv2_SXipboFPAsQ', true),
  ('UC283mFZQdF5R1N3-XErLcNg', 'Tampa Bay Downs', 'races', 'UU283mFZQdF5R1N3-XErLcNg', true),
  ('UCe3xqxd95jp8W6m_O93L-hg', 'Gulfstream Park', 'races', 'UUe3xqxd95jp8W6m_O93L-hg', true),
  ('UC7NsS9H61hQ51JLeaHHeivA', 'Del Mar', 'races', 'UU7NsS9H61hQ51JLeaHHeivA', true),
  ('UCZPwm5nBXbeRLYA5QB1OZaQ', 'Maryland Racing', 'races', 'UUZPwm5nBXbeRLYA5QB1OZaQ', true)
on conflict (channel_id) do nothing;

notify pgrst, 'reload schema';
commit;
