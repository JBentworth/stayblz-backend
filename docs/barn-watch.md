# Barn Watch

Live barn cameras for Stayblz. Hidden unless `FEATURE_BARN_WATCH` is exactly `on`. While the flag is off, a platform admin or a user listed in `BARN_WATCH_VIEWERS_JSON` can still open the barn routes for a private check. Everyone else gets 404. Camera upstream URLs stay on the server.

pm2 stays fork mode, 1 instance. Invites, accepted viewers, alert prefs, and on-call order are stored in `barn_watch_invites`, `barn_watch_viewers`, `barn_watch_alert_prefs`, and `barn_watch_on_call` after migration `202701090008_barn_watch_access`. Until that apply request lands, those rows stay in process memory and a restart loses them. Camera monitoring modes and per-camera watch settings load from Postgres. If a camera has no saved row, the seed inserts `watch` once (`ON CONFLICT DO NOTHING`) and does not infer Foaling from the camera id, name, or `BARN_CAMERAS_JSON` mode. Existing rows, including Stall 1's Foaling row, are never overwritten. The saved mode is the only switch for automatic camera alerts: `watch` is live view only, and `foaling` is watched. Saved `watchdogEnabled` is loaded with the mode and is not re-derived from the camera name or rewritten on boot. Pending escalations resume after a restart when `202701090015` is applied. A monitoring read failure logs the error code, keeps the last known in-memory modes, skips seeding, and retries with backoff. It does not treat a watch camera as Foaling, and it keeps alerting only when that camera's last known mode was foaling.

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
| `BARN_WATCH_SELF_SERVE` | Exactly `on` to persist Barn Bridge pairing, discovered cameras, and owner add/rename/remove. Default off. |
| `BARN_WATCH_MAX_STREAMS` | Per-server live camera limit. Adding past the limit stores the camera as `pending_capacity` and records an owner notice. No spending and no auto-resize. |
| `BARN_WATCH_BRIDGE_ORIGIN` | Optional go2rtc origin the Barn Bridge publishes to. Stream URLs are built from this origin and the camera stream name. Recorder logins stay on the bridge. |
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

`GET /api/features` reports `barnWatch`, `barnWatchCalls`, `barnWatchSelfServe`, and `barnWatchTv`.

`GET /api/me/barn-watch/barns` signed-in user → `{barns:[{id, name, cameras:[{id, name, mode, status, thumbnailPath}], alerts:{active, recent}}]}`. Lists every barn the user can watch with the same authorization as `GET /api/barns/:barnId/cameras`: owner or manager membership, or an accepted invite / env grant. A revoked invite drops that barn. Barns the user cannot open are omitted.

`GET /api/barns/:barnId/cameras` → `[{id, name, hasMain, hasSnapshot, status, isTest, playbackPath, mainPlaybackPath, snapshotPath}]`. Viewers get 200 when `FEATURE_BARN_WATCH=on` and 404 when it is off.

`GET /api/barns/:barnId/cameras/:cameraId/snapshot.jpg` viewer auth, cached about 4 seconds.

`POST /api/barns/:barnId/cameras/:cameraId/token` → `{token, expiresAt, playbackPath}`

`GET /api/barns/:barnId/cameras/:cameraId/hls/*` session or `?t=`

`POST /api/barns/:barnId/cameras/:cameraId/events` device key header `X-Barn-Watch-Device-Key`, body `{type, confidence, snapshotUrl?, at}` → `202 {accepted, eventId}`. A missing or malformed `confidence` (`false`, `[]`, whitespace, `null`, `NaN`, or a non-numeric string) is stored as `null` and does not 400 or suppress. `foaling`, `foaling_suspected`, and `mare_down_prolonged` bypass threshold, zone, schedule, and profile gating on this path. `down_long` on a foaling-mode camera bypasses schedule and profile gating.

`POST /api/barns/:barnId/watch-invites` `{userId}` (or `{invitedUserId}`) invites a Stayblz member. Owner only. Managers get 403. Writes an in-app notification and, when that member has push enabled, a device push. No SMS or email. `{name}` with no email or phone creates a link and sends nothing. `{email or phone, name?}` is owner only and sends email/SMS only on this call. `{channel:"link"}` creates a link without sending.

`GET /api/barns/:barnId/watch-invites` and `GET /api/barns/:barnId/watch-access` owner only. Returns owner, managers, accepted viewers, pending invites, and declined, expired, or revoked invites.

`GET /api/barns/:barnId/watch-people?q=` owner only. Managers get 403. `q` needs at least 2 characters. Matches display name, or an exact email. Never a partial email. Up to 10 people: `id`, `displayName`, `username`, `handle`, `avatarUrl`, `status` (`none`, `invited`, `viewer`, `member`), `canInvite`. No email, phone, or other private fields. Blocked people, either direction, are omitted. Stayblz accounts have no public handle, so `username` and `handle` are null.

`GET /api/barn-watch/invite-targets?userId=` signed-in owner of at least one barn. Managers get 403. Returns that member and each barn the owner owns with `status` `none`, `invited`, `viewer`, or `member`. A blocked pair or an unknown member gets `{user:null, barns:[]}`.

Granted viewers can watch cameras and read events. They cannot clear alerts, pause or resume a camera, take `real`/`cleaning`/`normal`/`false_alarm` actions, or submit tuning feedback. An on-call viewer may ack an alert they were notified about.

`GET /api/me/barn-watch/invites` pending member invites for the signed-in account.

`POST /api/barns/watch-invites/id/:inviteId/accept` and `.../decline` for the invited member. The notification link is `/barn-watch/invite/member/:inviteId`.

`DELETE /api/barns/:barnId/watch-invites/:inviteId` owner only.

`GET /api/public/barn-watch/invites/:token` no auth, rate-limited → `{barnName, inviterName, status}` where status is `pending`, `accepted`, `revoked`, or `expired`. No email, phone, or token is returned.

`POST /api/barns/watch-invites/:token/accept` signed-in accept.

`GET /api/barns/:barnId/watch-events?active=1` viewer auth → `[{id, cameraId, cameraName, type, severity, createdAt, at, timezone, hasSnapshot, snapshotStatus, snapshotPath, snapshotUrl, feedback, feedbackReason, acknowledged, acknowledgedBy?}]`. `createdAt` and `at` are the event time. `timezone` is the camera timezone (`America/Denver` for Supreme Q). `snapshotPath` is set when a JPEG is in process memory or in `barn_watch_event_snapshots` for that barn and event. The listing query reads only `event_id` from that table, filtered by `stable_id` and the listed event ids, in chunks under 1000 rows, and never loads `jpeg_base64`. A snapshot lookup failure is logged and the list falls back to memory. `snapshotStatus` is `available` when a JPEG is stored, `offline` for `no_video` and `foal_watch_offline` with no JPEG, and `none` otherwise. The same persisted event list feeds the active-alarm banner (`active=1`) and camera alert history (no `active` filter). Events are stored in `barn_watch_device_events`. A restart reloads them, and acknowledgements are written back, so an alarm that is still showing is also in history and can be acknowledged.

`GET /api/barns/:barnId/watch-events/:eventId/snapshot.jpg` requires sign-in and barn membership, including accepted invitees and platform admins. Serves the stored event JPEG. If the event is no longer in the capped memory list, the route loads the JPEG from `barn_watch_event_snapshots` only when `stable_id` matches the barn. Strangers and revoked invitees get 403. Unauthenticated callers get 401. An event that belongs to another barn gets 404. Missing snapshots get 404. Successful responses send `Cache-Control: private, no-store` and `X-Content-Type-Options: nosniff`.

When a new event is stored without a watcher JPEG, Stayblz captures one frame from that camera's configured `snapshotUrl` through the existing snapshot cache and upstream fetch. The capture uses a 4 second timeout, one retry, and a small concurrency limit, and it does not delay alert delivery. Device-supplied snapshot URLs are never fetched. Frames larger than 512 KB are downscaled with ffmpeg when that succeeds, otherwise skipped. Capture skips duplicates, events older than about 60 seconds, `no_video` and `foal_watch_offline`, and test cameras. A watcher JPEG is always preferred. Silently stored events, including watch-mode history, still get a capture. A failed Postgres write of a watcher JPEG is retried once. Snapshot rows stay until an owner-approved retention job exists.

`GET/PUT /api/barns/:barnId/watch-alerts/me` `{inApp, push, sms, email, call}`. Defaults are in-app, push, SMS, email, and call on.

`GET/PUT /api/barns/:barnId/watch-oncall` owner only, `{userIds: [...]}` in call order.

`POST /api/barns/:barnId/watch-events/:eventId/ack` barn owner, manager, or member. An on-call viewer may ack only an alert they were notified about. Ack is ack-only and does not accept a note.

`POST /api/barn-watch/:barnId/alerts/:eventId/action` barn owner, manager, or member. Granted viewers get 403 and cannot add notes. Body `{action:'cleaning'|'normal'|'real'|'false_alarm', pauseMinutes?:15|30|60, reason?, note?}`. `real` acknowledges and stops escalation. `cleaning` acknowledges and pauses that camera (default 30 minutes). `normal` acknowledges and quiets later non-critical events of that camera and type. `false_alarm` requires `reason` of `horse_standing`, `no_horse`, `people_in_stall`, `lighting_or_shadow`, or `other`. Every action accepts an optional `note`. The note is trimmed, a blank note is ignored, and a note longer than 500 characters returns 400 `barn_watch_alert_note_invalid`. `barn_watch_false_alarm_note_invalid` remains an alias on false-alarm note errors. On a non-critical event it acknowledges and quiets like `normal`. On a critical event, including `down_long` and the foaling types, it acknowledges and stops that event's escalation and never quiets later critical events. The label is stored in `barn_watch_alert_labels`. If that write fails, the alert is still acknowledged and the failure is logged. Each alert includes `action`, `actionBy`, `actionAt`, `feedbackReason`, `feedbackNote`, `feedbackAction`, `feedbackBy`, `feedbackAt`, `suppressedReason`, `rollupCount`, `rollupSince`, and `rollupLabel`.

`GET /api/barn-watch/:barnId/alert-labels` owner only. Managers, members, viewers, and platform admins get 403. Lists stored alert actions and notes with snapshot URLs for detector backtesting. `?format=csv` returns the same rows as CSV. Cells that start with `=`, `+`, `-`, `@`, tab, or CR are prefixed with a single quote.

`POST /api/barn-watch/:barnId/alerts/clear-all` `{cameraId?}`. Acknowledges open non-critical alerts. Critical alerts stay until acknowledged one by one. `foaling`, `foaling_suspected`, and `mare_down_prolonged` are always critical, even at warning severity, and `normal` never quiets them.

During a stall pause, a critical `down_long` sends one push labeled `during cleaning pause` to recipients with a working push device. A recipient with push disabled or no registered push device gets one SMS with that same label, and no call.

`POST /api/barn-watch/:barnId/cameras/:cameraId/pause` `{minutes:15|30|60}`. `DELETE` resumes. `GET /api/barns/:barnId/cameras` and monitoring include `pausedUntil` and `pausedBy`.

`GET/PUT /api/barns/:barnId/cameras/:id/monitoring` owner or manager. Body: `{mode, sensitivity, timezone, schedule, zones, recipients, watchdogEnabled, severityOverrides, profile}`. `profile` is the night watch: `nightStart`/`nightEnd` (default `20:00`–`06:00` in the camera timezone), `nightSensitivity` (`high`, threshold 0.5), `daySensitivity` (`med`, 0.65), confirmation windows, and `minLyingFrameRatio` (0.8). Night cannot be less sensitive than day. Changes are audit-logged.

`GET /api/barn-watch/device/config?barnId=` device key. Returns each camera's mode, zones, schedule, sensitivity, effective threshold, `eventTypes`, `eventTypeAliases`, and `profile`. When `BARN_WATCH_SELF_SERVE=on`, DB cameras added through the bridge are included and recorder passwords are omitted. Foaling `eventTypes` are `restless`, `up_down`, `down_long`, `horse_not_visible`, `no_video`, `video_restored`. Watch advertises none. Legacy names are advertised as `mare_down_prolonged` → `down_long`, `foaling_suspected` → `up_down`, `foaling` → `down_long`, and `no_horse` → `horse_not_visible`. Storage keeps `foaling`, `foaling_suspected`, and `mare_down_prolonged` as posted. Top-level `detector.states` are `standing`, `lying`, `not_visible`, and `person_present`. `not_visible` must never be mapped to `down_long` or `up_down`. `profile.active` is `day` or `night` from the event-time clock in the barn timezone. `profile.threshold` and `profile.confirmation` (`upDownConfirmSec`, `downLongSec`) are the values for that active window. Day confirmation defaults are 30s / 180s; night defaults are 15s / 108s.

`POST /api/barns/:barnId/watch-events/:id/feedback` `{label:'real'|'false_alarm'|'missed', reason?, note?}`. False alarm `reason` is `chores`, `person`, `animal`, `lighting`, or `other`. Feedback is stored with event id, camera, reason, user, and time. It does not mute any alert.

`GET /api/barns/:barnId/watch-training` owner. Per-camera `learned` line and reset time.

`POST /api/barns/:barnId/cameras/:cameraId/training/reset` owner. Ignores earlier feedback for that camera's tuning. Stored feedback rows stay.

`GET /api/barn-watch/device/tuning` device key. Per-camera tuning for the droplet watcher. `restless` can change after 3 `false_alarm` + `chores` marks in the same 30-minute local window within 14 days. The restless threshold multiplier is at most `1.5` and never mutes. `missed` raises camera sensitivity, bounded at `0.85`. `up_down` can change only from explicit #628 `normal` alert-action feedback (`note` contains `alert action normal`), daytime only, using the same 3-mark / 1.5 cap. At night the `up_down` multiplier stays `1`. `down_long` always stays at multiplier `1`, day and night. Critical thresholds are never raised by feedback. `no_video`, `video_restored`, `foal_watch_offline`, `horse_not_visible`, and `test_alert` always stay at multiplier `1`.

`POST /api/barns/:barnId/cameras/:id/clips?eventId=` device key, raw body, 8 MB cap. `GET /api/barns/:barnId/training-clips` owner only. Clips are kept 30 days.

Monitoring tables are in `migrations/202701090003_barn_watch_monitoring.sql`. That file was applied on 2027-01-01, but the API did not read or write it, so a restart reset every camera to Watch. The API now loads and saves those rows. `GET /api/barns/:barnId/cameras/:id/monitoring/audit` is owner or manager and lists who changed a camera, when, and the old and new values. Extra columns, the audit table, and pending escalations are in `migrations/202701090015_barn_watch_settings.sql` with a down file and apply request `db/apply-requests/202701090015_barn_watch_settings.apply`. Applying 015 adds columns and tables only. It does not change any camera's current mode and does not seed a Stall 1 `down_long` cap. Deploy does not apply 015. Until 015 is applied, mode, sensitivity, threshold, schedule, zones, and recipients still persist on the 003 table. #607 feedback tuning reads those saved values and does not write them back. Training clip bytes stay in memory.

## Barn Bridge self-serve

A future Stayblz Barn Bridge sits on the barn LAN, pairs by code, connects outbound only, keeps recorder logins locally, and publishes streams to Stayblz go2rtc. Stayblz never port-forwards and never stores recorder passwords. Only barn owners add or remove cameras. New cameras default to `watch` (Just watch). Foaling is used only when the owner picks it. Battery cameras such as Reolink Argus are flagged unsuitable for foal watch.

Phase 1 (this change, no droplet changes): persist pairing, devices, discovery, and added cameras; merge `BARN_CAMERAS_JSON` with DB cameras; owner rename/remove/revoke; capacity notices; watchdog scans DB-camera barns. Hidden unless `BARN_WATCH_SELF_SERVE=on`.

Phase 2: ship the Barn Bridge client, outbound tunnel, and go2rtc publish path.

Phase 3: frontend Add cameras wizard and All barns view.

`POST /api/barns/:barnId/watch-devices/pairing-code` owner → `{code, expiresAt}`. The code is 6 characters and lasts 15 minutes. Managers get 403 `Only this barn's owner can add cameras.` When self-serve is on, only the code hash is stored, the code is single-use, and creating a new code replaces the unused code for that barn.

`POST /api/barn-watch/device/pair` no auth, rate-limited, `{code, deviceName, hwInfo}` → `{barnId, deviceId, deviceKey}`. Only the key hash is stored. Expired or reused codes return 401. `BARN_WATCH_DEVICE_KEYS_JSON` remains a fallback.

`POST /api/barn-watch/device/cameras/discovered` device key, `[{ip, mac, model, manufacturer, rtspOk, onvifOk, needsCredentials, recorderId?, channelNumber?, battery?}]`.

`GET /api/barns/:barnId/watch-devices` and `GET /api/barns/:barnId/discovered-cameras` owner only. The browser list omits camera IPs. Discovered rows include `recorderId`, `channelNumber`, `battery`, and `foalWatchSuitable`. Heartbeat online means a heartbeat in the last 90 seconds.

`POST /api/barns/:barnId/discovered-cameras/:id/add` `{name, mode?}`. Default mode is `watch`. `mode: "foaling"` is accepted only when the owner picks it, and is refused for battery cameras. When self-serve is on, username and password are ignored and never stored. The response is `{id, name, mode, status}` where status is `live` or `pending_capacity`.

`GET /api/barns/:barnId/camera-capacity` owner, self-serve on → `{barnId, maxStreams, usedStreams, remaining, pending, notices}`.

`PATCH /api/barns/:barnId/cameras/:cameraId` owner, self-serve on, `{name}` renames a DB camera.

`DELETE /api/barns/:barnId/cameras/:cameraId` owner, self-serve on. Soft-deletes the camera, stops listing and monitoring, and keeps history.

`POST /api/barns/:barnId/watch-devices/:deviceId/revoke` owner, self-serve on. The device key stops working immediately.

`GET /api/barn-watch/device/config` returns DB cameras for the paired bridge. When self-serve is on it includes recorder/channel/stream fields and never returns cloud-stored recorder passwords.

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

Types: `restless`, `up_down`, `down_long`, `horse_not_visible`, `no_video`, `video_restored`, `foal_watch_offline`. Legacy aliases `foaling`, `foaling_suspected`, and `mare_down_prolonged` are accepted and stored as posted. `no_horse` is stored as `horse_not_visible`. `foaling`, `foaling_suspected`, and `mare_down_prolonged` are never threshold- or zone-suppressed. `horse_not_visible` is stored with its snapshot, defaults to severity `info`, is shown as `Horse not in view`, never starts SMS, email, or call escalation, and sends at most one push per camera per 30 minutes. If a warning `down_long` or `up_down` event's details explicitly say `horseVisible: false`, `horse_detected: false`, or `state: "not_visible"`, it is stored as `horse_not_visible` instead. Critical events and foaling alert types keep their original type. A missing visibility field fails toward alerting and keeps the original type. Severity is `info`, `warning`, or `critical` (`warn` is accepted as `warning`). Confidence is read from top-level `confidence` or `details.confidence` / `details.score` / `details.conf`, clamped to 0..1. A missing score is stored as `null`, not `1`. In saved `watch` mode, camera events are stored as inactive history with `suppressedReason: watch_mode` before any threshold or zone check. Only after that saved-mode check, if a score is present and below the camera's day/night threshold, the event is stored with `suppressedReason: "below_threshold"` and is not notified. If `details` has a normalized `point` or `bbox` and the camera has zones, a center inside an exclude zone or outside every include zone is stored with `suppressedReason: "outside_zone"` and is not notified. Missing or malformed confidence or zone data fails toward alerting. `no_video` and `foal_watch_offline` are never threshold- or zone-suppressed. Snapshot JPEG is capped at 512 KB decoded (`413` if larger). A path or URL is stored as an opaque reference and is never fetched. Only `critical` events and the dead-man offline alert start SMS/call escalation. `warning` notifies in-app and push. `info` is logged. `video_restored` resolves an open `no_video` or offline alert. The mode check runs before duplicate merge and before pause, quiet, or rollup.

Monitoring may set `severityOverrides`, for example `{"up_down":"warning"}`. Camera `foalingstall1` defaults `up_down` to a `warning` cap. A critical `down_long` on that camera escalates like any other critical alert: in-app/push, then SMS, then a Telnyx call. Saving or reloading camera settings does not write a `down_long` cap for `foalingstall1`.

`GET /api/barns/:barnId/watch-events/:id/attempts` owner only. Lists channel, recipient user id, provider id, status, and timestamps.

`GET/PUT /api/barns/:barnId/watch-test-schedule` owner only. `{enabled, time:"HH:MM", timezone}`. Default `20:00` `America/Denver`, disabled. Supreme Q can get a disabled default row. The daily test does not run until the owner turns it on.

`POST /api/barns/:barnId/watch-test-alert` owner only. Sends the same chain marked `TEST: Barn Watch daily check for <barn name>. Reply SEEN`.

`POST /api/barns/:barnId/watch-test-alert?channel=call&to=me` owner only. Places one TEST call to the requesting owner. Press 1 to acknowledge. It does not SMS or call anyone else.

`POST /api/me/push-subscriptions` `{endpoint, keys:{p256dh, auth}}`. `DELETE /api/me/push-subscriptions` `{endpoint}`. Barn Watch push also reads devices saved through `POST /api/notifications/push/subscribe`, so a restart still reaches those phones.

`GET /api/barns/:barnId/watch-health` owner only. Last heartbeat age, per-camera state, and the last event delivered.

`POST /api/barn-watch/self-test` device key or `BARN_WATCH_SELF_TEST_TOKEN`. Runs the alert pipeline in dry-run and never sends SMS, calls, or push.

Dead-man: every 30 seconds, one process. Heartbeats persist per barn device and per camera, including a multi-camera `cameras` array or map. A camera is watched only when its saved mode is `foaling`. Camera id, name, and heartbeat history do not turn foal-watch on. Switching a camera to `watch` sets `watchdogEnabled` false and cancels that camera's open escalations and pending SMS/calls. A 5-minute startup grace skips missing-heartbeat alarms after a process start so a pm2 reload cannot false-alarm. If there is no heartbeat for more than 5 minutes, or a foaling camera reports `no_video` or unhealthy for more than 5 minutes, Stayblz opens one CRITICAL `Barn Watch has stopped watching <camera/barn>` alert and escalates it on the same push, SMS, and call path as a foaling alert. Barn-wide outage and TEST alerts still send. One alert per outage, a reminder every 30 minutes, and a `watching restored` info message on recovery.

Critical chain: step 1 in-app and push to current barn members with alerts on; after `ESCALATION_SECONDS`, SMS the on-call list, or barn members when that list is empty; then Telnyx calls in on-call order (put Jason first for Supreme Q), with the same member fallback when on-call is empty. Press 1, reply `SEEN` or `1`, or tap Seen it. Any current member ack stops everyone. After `BARN_WATCH_CALL_ROUNDS`, SMS repeats until acked. If alert delivery throws or a recipient/channel pair fails, the device event response is 503 with `deliveryOk: false`, the failure is logged with barn/camera/event ids, and the owner can see a failed attempt. A retry of the same event id sends only to recipient/channel pairs that have not already succeeded, and it does not restart an escalation that is already running. Concurrent retries claim each pair in `barn_watch_alert_claims` so two processes cannot send the same pair twice. A duplicate post after full success sends nothing new. After a restart, device ingest restores the newest persisted event ids from `barn_watch_device_events`. A failed dedupe read is logged and the event is still accepted. Delivery reloads saved attempts and open escalations before deciding whether anything still needs to be sent. Calls claim the recipient, round, and attempt before dialing, so later rounds can call the same person again. A claim already owned for that round schedules another attempt instead of ending the chain. Watching-restored push honors the saved push opt-out. A claim RPC error is logged with its code; delivery then uses the in-memory claim, and a call claim error still places the call.

Device tables are in `migrations/202701090004_barn_watch_devices.sql` with a down file. Self-serve pairing hashes, revoke columns, recorder/channel/stream fields, soft delete, and capacity notices are in `migrations/202701090026_barn_watch_self_serve.sql` with a down file and apply request `db/apply-requests/202701090026_barn_watch_self_serve.apply`. 024 is alert notes on main. 025 is taken by open PRs #659 and #646. Deploy does not apply 026. Ingest, attempts, push subscriptions, and test schedules are in `migrations/202701090005_barn_watch_ingest.sql` with a down file. Dead-man heartbeats, camera watch state, last events, and outage dedupe are in `migrations/202701090009_barn_watch_deadman.sql` with a down file and apply request `db/apply-requests/202701090009_barn_watch_deadman.apply`. Cross-process alert send claims are in `migrations/202701090016_barn_watch_alert_claims.sql` with a down file and apply request `db/apply-requests/202701090016_barn_watch_alert_claims.apply`. Night profile, stored confidence, and `suppressed_reason` are in `migrations/202701090018_barn_watch_night_profile.sql` with a down file and apply request `db/apply-requests/202701090018_barn_watch_night_profile.apply`. That migration is new for this change, grants `service_role` on the table and functions, and notifies PostgREST to reload schema. Until those tables exist, the API keeps this state in process memory.

Feedback, training reset, and event JPEG copies are in `migrations/202701090010_barn_watch_feedback.sql` with a down file. The apply request is `db/apply-requests/202701090010_barn_watch_feedback.apply`. Until applied, feedback and snapshots stay in process memory.

Foaling events on the original camera route still text and in-app alert opted-in viewers immediately. If nobody acknowledges in time, Stayblz calls the on-call list one person at a time. Press 1, reply to the text, or tap Acknowledge to stop the rest.

## Scaling

Starlink upload is about 10–30 Mbps and sits behind CGNAT, so the barn must not serve one copy per viewer. With a shared cache, barn egress is roughly:

- 12 cameras × 0.4 Mbps sub ≈ 5 Mbps, always on while anyone is watching the grid
- plus one main stream, about 2–4 Mbps, only while someone opens full quality
- snapshots are a few tens of KB every 4 seconds per camera

That fits a 10–30 Mbps uplink. Viewer egress leaves Stayblz, not the barn: 20 viewers × 12 sub streams × 0.4 Mbps ≈ 96 Mbps from the API.

Later, put CloudFront in front of the HLS proxy, or run go2rtc on EC2 as a relay so the barn still uploads once and the relay fans out. Keep pm2 in fork mode with 1 instance so the in-memory cache stays shared.
