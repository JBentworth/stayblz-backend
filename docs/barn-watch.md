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
| `ESCALATION_SECONDS` | Seconds to wait for an acknowledgement before calling. Default 120. |
| `BARN_WATCH_CALL_ROUNDS` | How many times to walk the on-call list. Default 3. |
| `TELNYX_API_KEY`, `TELNYX_FROM_NUMBER`, `TELNYX_CONNECTION_ID`, `TELNYX_PUBLIC_KEY` | Voice calls and webhook signatures |
| `FEATURE_SMS` | Texts send only when this is exactly `on` |
| `EMAIL_PROVIDER`, `RESEND_API_KEY`, `EMAIL_FROM` | Invite and alert email |

Voice webhook: `POST /api/barns/watch-calls/webhook`. SMS replies that acknowledge a foaling alert can arrive on the existing `POST /api/sms/webhook`.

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

`GET /api/barns/:barnId/watch-events?active=1` viewer auth → `[{id, cameraId, cameraName, type, severity, createdAt, acknowledgedBy?}]` for active unacknowledged events.

`GET/PUT /api/barns/:barnId/watch-alerts/me` `{inApp, sms, email, call}`

`GET/PUT /api/barns/:barnId/watch-oncall` owner only, `{userIds: [...]}` in call order.

`POST /api/barns/:barnId/watch-events/:eventId/ack` any viewer.

`GET/PUT /api/barns/:barnId/cameras/:id/monitoring` owner or manager. Body: `{mode, sensitivity, timezone, schedule, zones, recipients}`.

`GET /api/barn-watch/device/config?barnId=` device key. Returns each camera's mode, zones, schedule, sensitivity, and threshold.

`POST /api/barns/:barnId/watch-events/:id/feedback` `{label:'real'|'false_alarm'|'missed', note?}`. False alarms raise the camera threshold; real or missed lower it.

`POST /api/barns/:barnId/cameras/:id/clips?eventId=` device key, raw body, 8 MB cap. `GET /api/barns/:barnId/training-clips` owner only. Clips are kept 30 days.

Monitoring tables are in `migrations/202701090003_barn_watch_monitoring.sql` with a down file. Deploy does not apply them. Until then the API keeps monitoring, thresholds, and clips in memory.

`POST /api/barns/:barnId/watch-devices/pairing-code` owner → `{code, expiresAt}`. The code is 6 characters and lasts 15 minutes.

`POST /api/barn-watch/device/pair` no auth, rate-limited, `{code, deviceName, hwInfo}` → `{barnId, deviceId, deviceKey}`. Only the key hash is stored. `BARN_WATCH_DEVICE_KEYS_JSON` remains a fallback.

`POST /api/barn-watch/device/cameras/discovered` device key, `[{ip, mac, model, manufacturer, rtspOk, onvifOk, needsCredentials}]`.

`GET /api/barns/:barnId/watch-devices` and `GET /api/barns/:barnId/discovered-cameras` owner or admin. The browser list omits camera IPs. Heartbeat online means a heartbeat in the last 90 seconds.

`POST /api/barns/:barnId/discovered-cameras/:id/add` `{name, mode, username?, password?}`. Credentials are encrypted at rest, sent only in device config, and never returned to browsers.

`POST /api/barn-watch/device/heartbeat` device key.

Device tables are in `migrations/202701090004_barn_watch_devices.sql` with a down file. Deploy does not apply them.

Foaling events text and in-app alert opted-in viewers immediately. If nobody acknowledges in time, Stayblz calls the on-call list one person at a time. Press 1, reply to the text, or tap Acknowledge to stop the rest.

## Scaling

Starlink upload is about 10–30 Mbps and sits behind CGNAT, so the barn must not serve one copy per viewer. With a shared cache, barn egress is roughly:

- 12 cameras × 0.4 Mbps sub ≈ 5 Mbps, always on while anyone is watching the grid
- plus one main stream, about 2–4 Mbps, only while someone opens full quality
- snapshots are a few tens of KB every 4 seconds per camera

That fits a 10–30 Mbps uplink. Viewer egress leaves Stayblz, not the barn: 20 viewers × 12 sub streams × 0.4 Mbps ≈ 96 Mbps from the API.

Later, put CloudFront in front of the HLS proxy, or run go2rtc on EC2 as a relay so the barn still uploads once and the relay fans out. Keep pm2 in fork mode with 1 instance so the in-memory cache stays shared.
