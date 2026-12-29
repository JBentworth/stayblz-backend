# Stayblz Barn View V1

Barn View is hidden unless `ENABLE_BARN_VIEW` is exactly `on`. Any other value, including unset, `ON`, or `true`, keeps every Barn View route closed.

Deploy does not apply SQL. Apply `migrations/202701030008_barn_view.sql` by hand after approval. Until then, routes answer `503` `{ code: "schema_pending" }`. Pair: `migrations/202701030008_barn_view.down.sql`.

## Setup Stayblz recommends

1. Spare phone tonight: mount a charged phone, create a `spare_phone` camera, upload JPEG frames.
2. Lowest-cost camera: TP-Link Tapo C210 (`B09Y8TLP25`) on stall Wi-Fi.
3. Most reliable overnight watch: Reolink PoE (`RLC-520A`, `B08LKC9BJ8`) plus a Barn Bridge on the barn network. Stayblz never needs the camera opened to the internet.
4. No barn Wi-Fi: Starlink Mini or GL.iNet GL-X2000, then PoE cameras. Do not use battery or 4G cameras such as Reolink Go PT Ultra.

Live playback uses MediaMTX. Set `MEDIAMTX_PUBLIC_HLS_BASE` to the public HLS origin. Playback tokens last 15 minutes and are bound to `user_id` + `camera_id`. MediaMTX re-checks live camera access on every auth callback. If the HLS base is unset, playback-token still returns the latest snapshot and `offline: true`.

## Environment

| Name | Purpose |
| --- | --- |
| `ENABLE_BARN_VIEW` | Must be exactly `on` |
| `MEDIAMTX_PUBLIC_HLS_BASE` | Public HLS origin for signed playback URLs |
| `MEDIAMTX_RTSP_PUBLISH_BASE` | Optional RTSP publish origin returned to a paired Barn Bridge |
| `BARN_VIEW_PLAYBACK_SECRET` | HMAC secret for playback tokens and RTSP encryption. Bridge and upload tokens use salted scrypt. Production fails closed if this, `BARN_VIEW_RTSP_KEY`, and `SUPABASE_SECRET_KEY` are all unset |
| `BARN_VIEW_RTSP_KEY` | Optional RTSP encryption secret. Falls back to the playback secret |
| `GEMINI_API_KEY` | AI Watch vision |

## Routes (`/api/barn-view`)

Barn View stays on `/api/barn-view`. It does not mount under `/api/workspace/reproduction`, so foaling camera routes can keep that path.

- `GET /compatible-cameras`
- `GET/POST /cameras`, `GET/PATCH/DELETE /cameras/:id`
- `POST /cameras/:id/horses`, `DELETE /cameras/:id/horses/:horseId`
- `GET/POST/DELETE /cameras/:id/access` and `/cameras/:id/grants`, plus `DELETE /cameras/:id/access/:grantId` and `/cameras/:id/grants/:grantId`
- `POST /cameras/:id/playback-token`
- `POST /cameras/:id/frame`, `GET /cameras/:id/frame`
- `GET /cameras/:id/events`, `POST /events/:eventId/acknowledge`
- `GET/POST /bridges`, `POST /bridges/pair`, `DELETE /bridges/:id`, `POST /bridges/heartbeat`
- `POST /mediamtx/auth`

API responses never include raw RTSP credentials or bridge token hashes. AI Watch assists and does not replace physical checks or a foaling attendant. Billing paywalls stay non-blocking.
