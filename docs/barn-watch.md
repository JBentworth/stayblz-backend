# Barn Watch

Live barn cameras for Stayblz. Hidden unless `FEATURE_BARN_WATCH` is exactly `on`. While the flag is off, a platform admin or a user listed in `BARN_WATCH_VIEWERS_JSON` can still open the barn routes for a private check. Everyone else gets 404. No database migration. Camera upstream URLs stay on the server.

pm2 stays fork mode, 1 instance. Viewer grants, invites, alert prefs, on-call order, and foaling escalation live in process memory.

## Who can watch

- Barn owner and managers (`stable_memberships` roles `owner` and `manager`)
- Platform admin
- People the owner grants: `BARN_WATCH_VIEWERS_JSON`, or a watch invite the signed-in person accepts

The existing barn membership model has no viewer role, so grants stay in env plus accepted invites.

## Turn it on for Supreme Q Racing

The barn id is `member_stables.id` for that barn. Look it up with:

```sql
select id, name from public.member_stables where name ilike '%Supreme Q%';
```

Or sign in as the barn owner and read `GET /api/workspaces`.

Tonight, before the barn camera is hooked up:

```
FEATURE_BARN_WATCH=on
BARN_WATCH_TEST_STREAM=1
BARN_CAMERAS_JSON={"<supreme-q-barn-id>":[{"id":"foaling-stall","name":"Foaling stall"}]}
```

A camera with no `subUrl` also uses the public test stream `https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8` and is marked `isTest: true`.

Later, the barn Mac runs go2rtc against the Reolink RTSP cameras and cloudflared publishes that outbound. Each camera should expose a low-res sub stream and, when needed, a full main stream:

```
https://<tunnel-host>/api/stream.m3u8?src=<camera-name>-sub
https://<tunnel-host>/api/stream.m3u8?src=<camera-name>
https://<tunnel-host>/api/frame.jpeg?src=<camera-name>
```

The barn uploads each quality once. Stayblz caches that playlist and its segments in memory and fans the same bytes out to every viewer. Viewers never pull from the barn per person. Main quality is fetched only while someone is watching it.

A go2rtc master playlist may point at a relative variant such as `hls/playlist.m3u8?id=...`. The proxy resolves that relative URI against the camera's upstream directory, keeps the session `id` query, and rewrites the variant and its segments to Stayblz paths. Use the plain `.m3u8` URL.

If the tunnel uses Cloudflare Access, put the service token in `upstreamHeaders`:

```
{"CF-Access-Client-Id":"...","CF-Access-Client-Secret":"..."}
```

## Environment

| Name | Purpose |
| --- | --- |
| `FEATURE_BARN_WATCH` | Exactly `on` to open the routes. Default off. |
| `FEATURE_BARN_WATCH_CALLS` | Exactly `on` to place foaling voice calls. Default off. |
| `BARN_CAMERAS_JSON` | Map of barn UUID to that barn's cameras `[{id, name, barnId?, subUrl?, mainUrl?, snapshotUrl?, upstreamHeaders?}]`. A camera is served only under its map key. If `barnId` is set, it must match that key. Supreme Q Racing cameras belong only under that barn's id. `upstreamHlsUrl` is accepted as `subUrl`. |
| `BARN_WATCH_MAX_SUB_STREAMS` | Max concurrent live sub streams per signed-in viewer. Default 16. |
| `BARN_WATCH_TEST_STREAM` | `1` forces the public test HLS stream |
| `BARN_WATCH_TOKEN_SECRET` | HMAC secret for 10-minute playback tokens. Falls back to `SUPABASE_SECRET_KEY`. |
| `BARN_WATCH_DEVICE_KEYS_JSON` | Map of barn id to the camera-device key |
| `BARN_WATCH_VIEWERS_JSON` | Map of barn id to viewer account ids or emails |
| `ESCALATION_SECONDS` | Seconds to wait for an acknowledgement before the next step. Default 120. |
| `BARN_WATCH_CALL_ROUNDS` | How many times to walk the on-call list. Default 3. |
| `BARN_WATCH_SMS_REPEAT_SECONDS` | After call rounds, SMS repeats this often until acked. Default 180. |
| `TELNYX_VOICE_API_KEY` | Call Control API key. Falls back to `TELNYX_API_KEY`. |
| `TELNYX_VOICE_FROM_NUMBER` | Dedicated Barn Watch voice number. Falls back to `TELNYX_FROM_NUMBER`. This number is not used for SMS. |
| `TELNYX_CONNECTION_ID` | Telnyx Call Control connection. `TELNYX_VOICE_CONNECTION_ID` is used first when set. |
| `TELNYX_OUTBOUND_VOICE_PROFILE_ID` | Optional outbound voice profile for Barn Watch calls. `TELNYX_VOICE_OUTBOUND_PROFILE_ID` is also accepted. |
| `TELNYX_PUBLIC_KEY` | Webhook signature key for Call Control and SMS. `TELNYX_VOICE_PUBLIC_KEY` is used first when set. |
| `TELNYX_API_KEY`, `TELNYX_FROM_NUMBER`, `TELNYX_MESSAGING_PROFILE_ID` | Existing Stayblz SMS config. Barn Watch texts use this 10DLC sender, not the voice number. `FEATURE_SMS` still gates the older barn texting path. Missing Telnyx settings log `provider not configured` and do not crash. |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | Web Push for Barn Watch. Falls back to `PUSH_VAPID_PUBLIC_KEY` / `PUSH_VAPID_PRIVATE_KEY`. Missing keys skip push and keep the SMS timer. |
| `FEATURE_SMS` | Legacy foaling texts send only when this is exactly `on` |
| `EMAIL_PROVIDER`, `RESEND_API_KEY`, `EMAIL_FROM` | Invite and alert email |

Voice webhook path: `POST /api/barns/watch-calls/webhook`. Production Call Control should use `https://api.stayblz-app.com/api/barns/watch-calls/webhook`. Signatures are checked with `TELNYX_PUBLIC_KEY`. Handled events: `call.answered`, `call.gather.ended` (DTMF 1 acks), `call.hangup`, and `call.machine.detection.ended`. SMS replies that acknowledge an alert can arrive on the existing `POST /api/sms/webhook`.

## API

`GET /api/features` reports `barnWatch` and `barnWatchCalls`.

`GET /api/barns/:barnId/cameras` → `[{id, name, hasMain, hasSnapshot, status, isTest, playbackPath, mainPlaybackPath, snapshotPath}]`. Viewers get 200 when `FEATURE_BARN_WATCH=on` and 404 when it is off.

`GET /api/barns/:barnId/cameras/:cameraId/snapshot.jpg` viewer auth, cached about 4 seconds.

`POST /api/barns/:barnId/cameras/:cameraId/token` → `{token, expiresAt, playbackPath}`

`GET /api/barns/:barnId/cameras/:cameraId/hls/*` session or `?t=`

`POST /api/barns/:barnId/cameras/:cameraId/events` device key header `X-Barn-Watch-Device-Key`, body `{type, confidence, snapshotUrl?, at}` → `202 {accepted, eventId}`

`POST /api/barns/:barnId/watch-invites` owner only, `{email or phone, name?}` → invite plus `copyableLink`. Sends email/SMS only on this call.

`GET /api/barns/:barnId/watch-invites` and `DELETE /api/barns/:barnId/watch-invites/:inviteId` owner only.

`GET /api/public/barn-watch/invites/:token` no auth, rate-limited → `{barnName, inviterName, status}` where status is `pending`, `accepted`, `revoked`, or `expired`. No email, phone, or token is returned.

`POST /api/barns/watch-invites/:token/accept` signed-in accept.

`GET /api/barns/:barnId/watch-events?active=1` viewer auth → `[{id, cameraId, cameraName, type, severity, createdAt, at, timezone, hasSnapshot, snapshotPath, snapshotUrl, feedback, feedbackReason, acknowledgedBy?}]`. `createdAt` and `at` are the event time. `timezone` is the camera timezone (`America/Denver` for Supreme Q). `snapshotPath` is set when the device sent a JPEG.

`GET /api/barns/:barnId/watch-events/:eventId/snapshot.jpg` authorized barn viewer. Serves the stored event JPEG. Strangers get 403. Missing snapshots get 404.

`GET/PUT /api/barns/:barnId/watch-alerts/me` `{inApp, sms, email, call}`

`GET/PUT /api/barns/:barnId/watch-oncall` owner only, `{userIds: [...]}` in call order.

`POST /api/barns/:barnId/watch-events/:eventId/ack` any viewer.

`GET/PUT /api/barns/:barnId/cameras/:id/monitoring` owner or manager. Body: `{mode, sensitivity, timezone, schedule, zones, recipients, watchdogEnabled, severityOverrides}`.

`GET /api/barn-watch/device/config?barnId=` device key. `cameras` is the foaling watcher list: only cameras in Foaling mode (or still on a post-foaling watch). Each foaling camera includes `mareName`, `pregnancyId`, `dueDate`, `coverDate`, `gestationDay`, `daysUntilDue`, `posture` (`normal` | `watch_closely` | `high_alert` | `post_foaling`), raised `sensitivity`/`threshold`, and `callOnWarning`. `allCameras` is the full barn list with modes and device secrets. Cameras not in Foaling mode must not produce foaling alerts.

`GET /api/barns/:barnId/watch-foaling` viewer auth. Mares on foal watch, sorted by due date, plus each camera's mode and mare summary. Dates come from the existing foaling list (`repro_pregnancies`).

`GET /api/barns/:barnId/watch-mares/picker` owner or manager. Foaling-list mares first, then the barn's other horses.

`PUT /api/barns/:barnId/cameras/:cameraId/mare` `{memberHorseId?, pregnancyId?, mareName?, stallionName?, coverDate?, dueDate?, clear?}`. Links the camera to that foaling-list pregnancy when one exists. A free-text name is allowed if the mare is not in Stayblz yet.

`POST /api/barns/:barnId/cameras/:cameraId/foal-signs` logs waxing, bagging up, udder, tailhead, milk calcium, and milk pH onto the mare card and the pregnancy watch log. Signs only raise posture.

`POST /api/barns/:barnId/cameras/:cameraId/foaled` writes the existing foaling record (`repro_foaling_records`) and can keep a 36-hour post-foaling watch.

`POST /api/barns/:barnId/watch-events/:id/feedback` `{label:'real'|'false_alarm'|'missed', reason?, note?}`. False alarm `reason` is `chores`, `person`, `animal`, `lighting`, or `other`. Feedback is stored with event id, camera, reason, user, and time. It does not mute any alert.

`GET /api/barns/:barnId/watch-training` owner. Per-camera `learned` line and reset time.

`POST /api/barns/:barnId/cameras/:cameraId/training/reset` owner. Ignores earlier feedback for that camera's tuning. Stored feedback rows stay.

`GET /api/barn-watch/device/tuning` device key. Per-camera tuning for the droplet watcher. Only `restless` can change. A 30-minute local window is desensitized only after 3 `false_alarm` + `chores` marks on `restless` in that window within 14 days. The restless threshold multiplier is at most `1.5` and never mutes. `missed` raises camera sensitivity, bounded at `0.85`. `down_long`, `up_down`, `no_video`, `video_restored`, `foal_watch_offline`, and `test_alert` always stay at multiplier `1`.

`POST /api/barns/:barnId/cameras/:id/clips?eventId=` device key, raw body, 8 MB cap. `GET /api/barns/:barnId/training-clips` owner only. Clips are kept 30 days.

Monitoring tables are in `migrations/202701090003_barn_watch_monitoring.sql` with a down file. Deploy does not apply them. Until then the API keeps monitoring, thresholds, and clips in memory.

Mare assignment is in `migrations/202701090012_barn_watch_mares.sql` with a down file. The apply request is `db/apply-requests/202701090012_barn_watch_mares.apply`. Until that file is applied, assignments stay in process memory.

`POST /api/barns/:barnId/watch-devices/pairing-code` owner → `{code, expiresAt}`. The code is 6 characters and lasts 15 minutes.

`POST /api/barn-watch/device/pair` no auth, rate-limited, `{code, deviceName, hwInfo}` → `{barnId, deviceId, deviceKey}`. Only the key hash is stored. `BARN_WATCH_DEVICE_KEYS_JSON` remains a fallback.

`POST /api/barn-watch/device/cameras/discovered` device key, `[{ip, mac, model, manufacturer, rtspOk, onvifOk, needsCredentials}]`.

`GET /api/barns/:barnId/watch-devices` and `GET /api/barns/:barnId/discovered-cameras` owner or admin. The browser list omits camera IPs. Heartbeat online means a heartbeat in the last 90 seconds.

`POST /api/barns/:barnId/discovered-cameras/:id/add` `{name, mode, username?, password?}`. Credentials are encrypted at rest, sent only in device config, and never returned to browsers.

Device routes accept `X-Barn-Watch-Device-Key: <token>` or `Authorization: Bearer <token>`. The key maps to exactly one barn.

`POST /api/barn-watch/device/heartbeat` device key. Empty body still marks the paired device online. Camera body:

```json
{"type":"heartbeat","camera":"foalingstall1","ts":"2027-01-01T08:00:00.000Z","video_ok":true,"last_frame_age_s":1.2,"fps_sampled":8,"cpu":0.31,"mem":0.44,"producer_ok":true,"producer_status":"ok","pending_events":0,"uptime_s":1200}
```

Stores the latest per camera, including those extra fields. `GET /api/barns/:barnId/watch-heartbeats` shows them to the barn owner. A camera from another barn is rejected.

`POST /api/barn-watch/device/events` device key. One event per POST, with client `id` and `Idempotency-Key` equal to that id. Arrays are still accepted. Rate-limited per device. Dedupe is `(barn, id)`, or `(barn, camera, ts, type)` when there is no id. A retry returns `200` `{duplicate:true}`.

```json
{"id":"evt-1","ts":"2027-01-01T08:01:00.000Z","camera":"foalingstall1","type":"no_video","severity":"critical","details":{"seconds":30},"snapshot":"<base64 jpeg, data URL, or opaque path>"}
```

Types: `restless`, `up_down`, `down_long`, `no_video`, `video_restored`. Severity is `info`, `warning`, or `critical` (`warn` is accepted as `warning`). Snapshot JPEG is capped at 512 KB decoded (`413` if larger). A path or URL is stored as an opaque reference and is never fetched. Only `critical` events and the dead-man offline alert start SMS/call escalation. `warning` notifies in-app and push. `info` is logged. `video_restored` resolves an open `no_video` or offline alert.

Monitoring may set `severityOverrides`, for example `{"up_down":"warning","down_long":"warning"}`. Camera `foalingstall1` defaults those two types to a `warning` cap, so only `no_video`/`critical` and the dead-man switch escalate.

`GET /api/barns/:barnId/watch-events/:id/attempts` owner only. Lists channel, recipient user id, provider id, status, and timestamps.

`GET/PUT /api/barns/:barnId/watch-test-schedule` owner only. `{enabled, time:"HH:MM", timezone}`. Default `20:00` `America/Denver`, disabled. Supreme Q can get a disabled default row. The daily test does not run until the owner turns it on.

`POST /api/barns/:barnId/watch-test-alert` owner only. Sends the same chain marked `TEST: Barn Watch daily check for <barn name>. Reply SEEN`.

`POST /api/barns/:barnId/watch-test-alert?channel=call&to=me` owner only. Places one TEST call to the requesting owner. Press 1 to acknowledge. It does not SMS or call anyone else.

`POST /api/me/push-subscriptions` `{endpoint, keys:{p256dh, auth}}`. `DELETE /api/me/push-subscriptions` `{endpoint}`.

`GET /api/barns/:barnId/watch-health` owner only. Last heartbeat age, per-camera state, and the last event delivered.

`POST /api/barn-watch/self-test` device key or `BARN_WATCH_SELF_TEST_TOKEN`. Runs the alert pipeline in dry-run and never sends SMS, calls, or push.

Dead-man: every 30 seconds, one process. The #588 switch already ran on this timer, but it ignored a camera that had never sent a heartbeat and only watched cameras whose in-memory monitoring mode was foaling. Monitoring defaults to watch and is lost on restart, so a silent watcher did not alert. Heartbeats now persist per barn device and per camera, including a multi-camera `cameras` array or map. Configured foaling cameras stay watched even when monitoring memory is the default, and any camera that is sending heartbeats is watched too. A 5-minute startup grace skips missing-heartbeat alarms after a process start so a pm2 reload cannot false-alarm. If there is no heartbeat for more than 5 minutes, or a foaling camera reports `no_video` or unhealthy for more than 5 minutes, Stayblz opens one CRITICAL `Barn Watch has stopped watching <camera/barn>` alert and escalates it on the same push, SMS, and call path as a foaling alert. One alert per outage, a reminder every 30 minutes, and a `watching restored` info message on recovery.

Critical chain: step 1 in-app and push to current barn members with alerts on; after `ESCALATION_SECONDS`, SMS the on-call list; then Telnyx calls in on-call order (put Jason first for Supreme Q). Press 1, reply `SEEN` or `1`, or tap Seen it. Any current member ack stops everyone. After `BARN_WATCH_CALL_ROUNDS`, SMS repeats until acked.

Device tables are in `migrations/202701090004_barn_watch_devices.sql` with a down file. Ingest, attempts, push subscriptions, and test schedules are in `migrations/202701090005_barn_watch_ingest.sql` with a down file. Dead-man heartbeats, camera watch state, last events, and outage dedupe are in `migrations/202701090009_barn_watch_deadman.sql` with a down file and apply request `db/apply-requests/202701090009_barn_watch_deadman.apply`. Until those tables exist, the API keeps this state in process memory.

Feedback, training reset, and event JPEG copies are in `migrations/202701090010_barn_watch_feedback.sql` with a down file. The apply request is `db/apply-requests/202701090010_barn_watch_feedback.apply`. Until applied, feedback and snapshots stay in process memory.

Foaling events on the original camera route still text and in-app alert opted-in viewers immediately. If nobody acknowledges in time, Stayblz calls the on-call list one person at a time. Press 1, reply to the text, or tap Acknowledge to stop the rest.

## Scaling

Starlink upload is about 10–30 Mbps and sits behind CGNAT, so the barn must not serve one copy per viewer. With a shared cache, barn egress is roughly:

- 12 cameras × 0.4 Mbps sub ≈ 5 Mbps, always on while anyone is watching the grid
- plus one main stream, about 2–4 Mbps, only while someone opens full quality
- snapshots are a few tens of KB every 4 seconds per camera

That fits a 10–30 Mbps uplink. Viewer egress leaves Stayblz, not the barn: 20 viewers × 12 sub streams × 0.4 Mbps ≈ 96 Mbps from the API.

Later, put CloudFront in front of the HLS proxy, or run go2rtc on EC2 as a relay so the barn still uploads once and the relay fans out. Keep pm2 in fork mode with 1 instance so the in-memory cache stays shared.
