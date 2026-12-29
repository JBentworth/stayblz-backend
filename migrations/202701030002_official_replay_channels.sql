-- Official track YouTube channels that publish race replays.
-- Los Alamitos, Thistledown, and Belterra Park. Mahoning Valley's official
-- channel is not added: its current uploads are casino promotions, not replays.
-- Additive only. Does not fetch or store videos by itself.

begin;

insert into public.youtube_channels (channel_id, name, category, uploads_playlist_id, embed_ok) values
  ('UCzU39Vjjyv2_SXipboFPAsQ', 'Los Alamitos Race Course', 'races', 'UUzU39Vjjyv2_SXipboFPAsQ', true),
  ('UCNhciVK31Coupj7VpFrQSZA', 'Thistledown', 'races', 'UUNhciVK31Coupj7VpFrQSZA', true),
  ('UCTfeLVhKhulmCkbseRLggoQ', 'Belterra Park', 'races', 'UUTfeLVhKhulmCkbseRLggoQ', true)
on conflict (channel_id) do nothing;

notify pgrst, 'reload schema';
commit;
