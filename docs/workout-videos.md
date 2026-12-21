# Stayblz TV workout videos

`FEATURE_WORKOUT_VIDEOS` defaults on. Off means the workout routes answer 404. See `docs/rollback.md`.

Los Alamitos Quarter Horse workout pages (`WorkVideos.aspx`) are read once a day, plus a one-time backfill of the last 90 days. After that backfill finishes, the daily pass looks back 45 days so a clip posted weeks after its work date is still picked up. `WORKOUTS_LOSALAMITOS_LOOKBACK_DAYS` changes that daily window; unset or invalid keeps 45, and a value above 90 is capped at 90. The job sends `StayblzWorkoutBot/1.0 (+https://stayblz-app.com; workout catalog)`, waits two seconds between requests, and stops if `robots.txt` disallows `/WorkVideos` or `/`. A missing robots file is treated as allowed. Each clip is transcoded with ffmpeg to H.264 MP4 at 720p with `+faststart`, plus a poster JPG, and stored in the same private media store as other Stayblz files (`stayblz/workouts/` on R2 when R2 is configured, otherwise the `community-media` bucket). The row keeps the source file URL, the page URL, and the credit `Video: Los Alamitos Race Course`. A set with two horses links both, with inside or outside gate. Horse names are stored without trailing gate, time, breed, or listing notes such as `(middle)`, `(outside) :12.6 (PAINT)`, or `(hand timed)`. Existing rows are left as stored.

YouTube channels live in `youtube_channels` (admin can add one). The daily sync reads each channel's latest uploads with `playlistItems` (one quota unit). It does not call search. `POST /api/admin/workouts/youtube-backfill` walks older playlist pages, bounded by `lookbackDays` (default 90, max 730) and `maxPages` (default 6, max 20). The daily job also walks 3 older pages covering 45 days. Both paths store metadata only, including the description and race chapter timestamps in `owner_name`, and skip a video id already stored. `YOUTUBE_API_KEY` unset skips that sync and leaves clips already stored. Embedding is re-checked with oEmbed every 30 days; a video YouTube no longer embeds is hidden. Playback is `https://www.youtube-nocookie.com/embed/<videoId>` only. A public horse profile never receives an unclipped full-day stream.

Los Alamitos ingest matches each sanitized horse name to `owner_horses` and `racing_horses`, including `workout_index_horses.aliases`. One exact hit is stored as `confirmed` with confidence 1, and an owner-horse hit also sets `workout_index_horses.redirect_horse_id`. A close or ambiguous hit stays `suggested` with lower confidence. Daily runs re-check unmatched and suggested clip horses. An existing `confirmed` link is never overwritten. The API never marks a match verified.

`WORKOUTS_SOURCE_LOSALAMITOS=off` or `WORKOUTS_SOURCE_YOUTUBE=off` hides that source at once. Admins can toggle a source or hide one clip.

The daily job and `POST /api/admin/workouts/ingest` (staff only, 8 starts an hour) share one run. A second start while that run is going answers 409. Each video download gives up after 2 minutes, and ffmpeg gives up after 3 minutes, so one stuck file does not block the rest. A failed clip is logged with its URL and saved on `workout_ingest_state.last_error` with `last_run_at`. The 90-day walk stays unfinished until a run completes with no clip errors, so those files are tried again. A source file that answers `404` is skipped and logged quietly; it does not count as a clip error and does not keep the backfill open. Clips already stored are not downloaded again.

Los Alamitos encodes use `FFMPEG_PATH` when that file exists, otherwise `ffmpeg` on `PATH`, otherwise the `ffmpeg-static` binary installed with the API (`npm ci` downloads the linux build and the deploy marks it executable). Startup logs which one is used. The encode is capped at two threads. If none of the three can run, the Los Alamitos run records that and does not download files. A missing `YOUTUBE_API_KEY` is recorded the same way for the YouTube source and is not printed.

## Storage

A Los Alamitos source clip is about 29 MB. The 720p file is estimated at 12 MB, plus an 80 KB poster. Forty clips a day for 90 days is about 3,600 files and about 43 GB. After that, about 40 new clips a day is about 0.5 GB a day.

On Cloudflare R2 (the store Stayblz uses when `R2_*` is set) storage is about $0.015 per GB-month, so 43 GB is about $0.65 a month, and egress is not billed. On Supabase Storage the rate is about $0.021 per GB-month (about $0.90 for 43 GB) after the plan's included gigabytes. The Pro plan includes 100 GB, so this backfill fits in that allowance while the bucket is otherwise under the cap. YouTube rows store no video bytes.

## API

`GET /api/tv/workouts?track=&date=&breed=&followed=true&limit=`

`GET /api/tv/rows` — Your horses, Los Alamitos morning works, Recent workouts (the last 14 days, or the newest 20 workout clips when that window is empty), Races, Sales under tack, Shows. Each clip includes `horse_name`, and `horseId` / `horseSlug` when a Stayblz horse is matched. A suggestion is labeled `Suggested match · Not verified`.

`GET /api/tv/horses?q=` — signed-in members. Horses that have at least one clip: name, matched horse id (or null), clip count, latest clip date, and the poster of that clip. Newest clip first. `q` filters the name. Off with `FEATURE_WORKOUT_VIDEOS` (404).

`GET /api/tv/youtube` and `GET /api/tv/playback` include `horse_name`, `horseId`, and `horseSlug`. A race-card title has no horse name, so those fields are null. A title that names a workout horse is matched the same way, still only as a suggestion.

`GET /api/horses/:id/workouts`

`GET /api/tv/workouts/:id` is public so Facebook can read the share card without a session. The body is `{ workout }`. `posterUrl` is YouTube's poster when the clip is a YouTube video. `description` is the horse, time, gate, and trainer. `horseId` and `horseName` name the horse. `sourceName` is the credit without the "Video:" prefix, and `sourceUrl` is the track page or the watch page. `verified` is always false.

`POST /api/tv/workouts/:id/confirm` `{ "horseId", "accept" }` is the lead owner only. `accept: true` saves the suggestion as confirmed. `accept: false` leaves it unmatched. The response is `{ workout }` and `verified` stays false.

A newly stored daily-run clip whose work date is in the last 7 days, and whose horse match is `confirmed`, uses `notify({ kind: "workout" })` with the title `New workout video for <Horse Name> at <Track>`. Owners, co-owners, barn members, racing followers, Virtual Stayblz followers, and workout-index followers are included. A person who muted that horse, or who turned racing alerts off, is left out. The same person is not notified twice for the same clip. Historical backfill clips do not notify. That kind is already in the racing category, so the person's existing racing setting applies. No email or SMS is sent.
