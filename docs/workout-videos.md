# Stayblz TV workout videos

`FEATURE_WORKOUT_VIDEOS` defaults on. Off means the workout routes answer 404. See `docs/rollback.md`.

Los Alamitos Quarter Horse workout pages (`WorkVideos.aspx`) are read once a day, plus a one-time backfill of the last 90 days. The job sends `StayblzWorkoutBot/1.0 (+https://stayblz-app.com; workout catalog)`, waits two seconds between requests, and stops if `robots.txt` disallows `/WorkVideos` or `/`. A missing robots file is treated as allowed. Each clip is transcoded with ffmpeg to H.264 MP4 at 720p with `+faststart`, plus a poster JPG, and stored in the same private media store as other Stayblz files (`stayblz/workouts/` on R2 when R2 is configured, otherwise the `community-media` bucket). The row keeps the source file URL, the page URL, and the credit `Video: Los Alamitos Race Course`. A set with two horses links both, with inside or outside gate.

YouTube channels live in `youtube_channels` (admin can add one). The sync reads each channel's uploads playlist with `playlistItems` (one quota unit). It does not call search. `YOUTUBE_API_KEY` unset skips that sync and leaves clips already stored. Embedding is re-checked with oEmbed every 30 days; a video YouTube no longer embeds is hidden. Playback is `https://www.youtube-nocookie.com/embed/<videoId>` only.

A name match is `suggested` until the horse's owner confirms it. The API never marks a match verified.

`WORKOUTS_SOURCE_LOSALAMITOS=off` or `WORKOUTS_SOURCE_YOUTUBE=off` hides that source at once. Admins can toggle a source or hide one clip.

The daily job and `POST /api/admin/workouts/ingest` (staff only, 8 starts an hour) share one run. A second start while that run is going answers 409. Each video download gives up after 2 minutes, and ffmpeg gives up after 3 minutes, so one stuck file does not block the rest. A failed clip is logged with its URL and saved on `workout_ingest_state.last_error` with `last_run_at`. The 90-day walk stays unfinished until a run completes with no clip errors, so those files are tried again. Clips already stored are not downloaded again.

`ffmpeg` must be on the server's PATH. The deploy does not install it. When it is missing, the Los Alamitos run records `ffmpeg is not on PATH` and does not download files. A missing `YOUTUBE_API_KEY` is recorded the same way for the YouTube source and is not printed.

## Storage

A Los Alamitos source clip is about 29 MB. The 720p file is estimated at 12 MB, plus an 80 KB poster. Forty clips a day for 90 days is about 3,600 files and about 43 GB. After that, about 40 new clips a day is about 0.5 GB a day.

On Cloudflare R2 (the store Stayblz uses when `R2_*` is set) storage is about $0.015 per GB-month, so 43 GB is about $0.65 a month, and egress is not billed. On Supabase Storage the rate is about $0.021 per GB-month (about $0.90 for 43 GB) after the plan's included gigabytes. The Pro plan includes 100 GB, so this backfill fits in that allowance while the bucket is otherwise under the cap. YouTube rows store no video bytes.

## API

`GET /api/tv/workouts?track=&date=&breed=&followed=true&limit=`

`GET /api/tv/rows` — Your horses, Los Alamitos morning works, Workouts of the day, Sales under tack, Shows.

`GET /api/horses/:id/workouts`

`GET /api/tv/workouts/:id` is public so Facebook can read the share card without a session. The body is `{ workout }`. `posterUrl` is YouTube's poster when the clip is a YouTube video. `description` is the horse, time, gate, and trainer. `horseId` and `horseName` name the horse. `sourceName` is the credit without the "Video:" prefix, and `sourceUrl` is the track page or the watch page. `verified` is always false.

`POST /api/tv/workouts/:id/confirm` `{ "horseId", "accept" }` is the lead owner only. `accept: true` saves the suggestion as confirmed. `accept: false` leaves it unmatched. The response is `{ workout }` and `verified` stays false.

A new clip for a horse someone owns or follows, from the last 7 days, uses `notify({ kind: "workout" })`. That kind is already in the racing category, so the person's existing racing setting applies.
