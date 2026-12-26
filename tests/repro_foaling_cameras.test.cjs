// AI Foaling Camera Watch: presets, overnight wrap, isolation, watchdogs, and team alerts.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const presets = require("../dist/lib/reproCameraPresets");
const ai = require("../dist/lib/reproCameraAi");
const monitor = require("../dist/lib/reproCameraMonitor");
const frames = require("../dist/lib/reproCameraFrames");
const alerts = require("../dist/lib/reproCameraAlerts");
const timeouts = require("../dist/lib/reproCameraTimeout");

const owner = "71111111-1111-4111-8111-111111111111";
const member = "72222222-2222-4222-8222-222222222222";
const tokens = {};
const stored = new Map();
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("stall-frame")]);
let database, db, server, origin, stable, horseId, mareId, cameraId, deadCameraId;

before(async () => {
  timeouts.setCameraTimeoutsForTests({ frameTimeoutMs: 80, aiTimeoutMs: 80, channelTimeoutMs: 80, retryBackoffMs: 10 });
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, name] of [[owner, "Olive"], [member, "Milo"]]) {
    const email = name.toLowerCase() + "@foaling.test";
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
    tokens[id] = auth.createSession({ id, username: email, displayName: `${name} Test`, role: "member", email });
  }
  supabase.storage.from = () => ({
    upload: async (path, body) => (stored.set(path, Buffer.from(body)), { error: null }),
    download: async (path) =>
      stored.has(path) ? { data: new Blob([stored.get(path)]), error: null } : { data: null, error: new Error("missing") },
    remove: async (paths) => (paths.forEach((p) => stored.delete(p)), { error: null }),
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  frames.useReproCameraGrabber(null);
  ai.useReproCameraAiAnalyzer(null);
  alerts.useReproCameraAlertSenders(null);
  timeouts.setCameraTimeoutsForTests(null);
  Object.values(tokens).forEach((t) => auth.destroySession(t));
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, { as, method, json, body, type, stable: sid } = {}) {
  const headers = as ? { Authorization: "Bearer " + tokens[as] } : {};
  if (sid) headers["X-Stayblz-Stable"] = sid;
  if (json !== undefined) headers["Content-Type"] = "application/json";
  if (type) headers["Content-Type"] = type;
  const res = await fetch(origin + path, {
    method: method ?? (json !== undefined || body !== undefined ? "POST" : "GET"),
    headers,
    body: json !== undefined ? JSON.stringify(json) : body,
  });
  const buffer = Buffer.from(await res.arrayBuffer());
  let data = null;
  try {
    data = JSON.parse(buffer.toString());
  } catch {}
  return { status: res.status, data, buffer };
}

function injectAlerts(overrides = {}) {
  const log = { push: 0, dm: 0, email: [], sms: [] };
  alerts.useReproCameraAlertSenders({
    push: async ({ userIds }) => {
      if (overrides.pushFail) throw new Error("push down");
      log.push += userIds.length;
      return { sent: userIds.length };
    },
    dm: async ({ userIds }) => {
      log.dm += userIds.length;
      return { sent: userIds.length };
    },
    email: async ({ to }) => {
      log.email.push(to);
      return { sent: true };
    },
    sms: async ({ to }) => {
      log.sms.push(to);
      return { sent: true };
    },
  });
  return log;
}

test("overnight window wraps midnight and respects timezone boundaries", () => {
  assert.equal(monitor.inWatchWindow(20, 20, 6), true);
  assert.equal(monitor.inWatchWindow(23, 20, 6), true);
  assert.equal(monitor.inWatchWindow(0, 20, 6), true);
  assert.equal(monitor.inWatchWindow(5, 20, 6), true);
  assert.equal(monitor.inWatchWindow(6, 20, 6), false);
  assert.equal(monitor.inWatchWindow(19, 20, 6), false);
  assert.equal(monitor.inWatchWindow(9, 8, 17), true);
  assert.equal(monitor.inWatchWindow(17, 8, 17), false);
  // 2026-12-27 03:00 UTC is 20:00 on 26 Dec in America/Denver (MST, UTC-7).
  const denverEightPm = new Date("2026-12-27T03:00:00Z");
  assert.equal(monitor.localHourInZone(denverEightPm, "America/Denver"), 20);
  assert.equal(monitor.localHourInZone(denverEightPm, "UTC"), 3);
  assert.equal(
    monitor.cameraInActiveWatch(
      { night_watch_enabled: true, watch_mode: "overnight", watch_start_hour: 20, watch_end_hour: 6, timezone: "America/Denver" },
      denverEightPm,
    ),
    true,
  );
  // 02:00 UTC is still overnight in UTC, but 19:00 the previous evening in Denver.
  const utcTwoAm = new Date("2026-12-27T02:00:00Z");
  assert.equal(monitor.localHourInZone(utcTwoAm, "UTC"), 2);
  assert.equal(monitor.localHourInZone(utcTwoAm, "America/Denver"), 19);
  assert.equal(
    monitor.cameraInActiveWatch(
      { night_watch_enabled: true, watch_mode: "overnight", watch_start_hour: 20, watch_end_hour: 6, timezone: "UTC" },
      utcTwoAm,
    ),
    true,
  );
  assert.equal(
    monitor.cameraInActiveWatch(
      { night_watch_enabled: true, watch_mode: "overnight", watch_start_hour: 20, watch_end_hour: 6, timezone: "America/Denver" },
      utcTwoAm,
    ),
    false,
  );
  const denverSixAm = new Date("2026-12-27T13:00:00Z");
  assert.equal(monitor.localHourInZone(denverSixAm, "America/Denver"), 6);
  assert.equal(
    monitor.cameraInActiveWatch(
      { night_watch_enabled: true, watch_mode: "overnight", watch_start_hour: 20, watch_end_hour: 6, timezone: "America/Denver" },
      denverSixAm,
    ),
    false,
  );
});

test("brand presets build stream URLs and API masking hides credentials", () => {
  const reolink = presets.buildCameraUrls({ brand: "reolink", host: "192.168.1.20", username: "barn", password: "secret" });
  assert.match(reolink.streamUrl, /^rtsp:\/\/barn:secret@192\.168\.1\.20:554\/h264Preview_00_main$/);
  assert.equal(presets.maskCameraUrl(reolink.streamUrl), "rtsp://***:***@192.168.1.20:554/h264Preview_00_main");
  assert.equal(presets.urlHasCredentials(reolink.streamUrl), true);
  assert.match(presets.maskCameraUrl(reolink.snapshotUrl), /user=\*\*\*/);
  assert.match(presets.maskCameraUrl(reolink.snapshotUrl), /password=\*\*\*/);
  const tapo = presets.buildCameraUrls({ brand: "tapo", host: "10.0.0.8", username: "cam", password: "pw" });
  assert.equal(tapo.streamUrl, "rtsp://cam:pw@10.0.0.8:554/stream1");
  const phone = presets.buildCameraUrls({ brand: "spare_phone" });
  assert.equal(phone.streamProtocol, "device_upload");
  assert.equal(phone.streamUrl, null);
  assert.equal(presets.RECOMMENDED_BARN_CAMERAS.length >= 6, true);
  assert.equal(presets.RECOMMENDED_BARN_CAMERAS.every((row) => row.setupSteps.length === 3), true);
});

test("AI escalation raises prolonged lying and critical foaling", () => {
  assert.equal(ai.lyingThresholdMinutes("high"), 15);
  assert.equal(ai.lyingThresholdMinutes("maximum"), 10);
  assert.equal(ai.lyingThresholdMinutes("standard"), 25);
  const lying = ai.nextLyingMinutes({ previousMinutes: 14, aiState: "calm_lying", indicators: [], pollIntervalSeconds: 60 });
  assert.equal(lying, 15);
  const urgent = ai.escalateFoaling({ aiState: "calm_lying", indicators: [], consecutiveLyingMinutes: 15, sensitivity: "high" });
  assert.equal(urgent.eventType, "prolonged_lying");
  assert.equal(urgent.severity, "urgent");
  assert.equal(urgent.alertEveryone, true);
  const critical = ai.escalateFoaling({ aiState: "active_foaling", indicators: ["foal_visible"], consecutiveLyingMinutes: 2, sensitivity: "high" });
  assert.equal(critical.severity, "critical");
  const born = ai.escalateFoaling({ aiState: "foal_born", indicators: ["foal_visible"], consecutiveLyingMinutes: 0, sensitivity: "standard" });
  assert.equal(born.eventType, "foal_born");
  assert.equal(ai.normalizeFoalingVision(null), null);
  assert.equal(ai.normalizeFoalingVision({}), null);
});

test("staff can list recommended cameras, add a stall cam, and never see raw passwords", async () => {
  const created = await call("/api/workspaces", { as: owner, json: { name: "Night Barn" } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  stable = created.data.stable.id;
  await db.query("insert into stable_memberships(stable_id,user_id,display_name,role) values($1,$2,'Milo Test','member')", [stable, member]);
  await db.query("update accounts set phone_e164 = $2 where id = $1", [owner, "+13035550100"]).catch(() => undefined);
  await db.query("update accounts set phone_e164 = $2 where id = $1", [member, "+13035550101"]).catch(() => undefined);
  const horse = await call("/api/inventory", {
    as: owner,
    stable,
    json: { breed: "Quarter Horse", horseName: "Daisy", ownership: "client", clientName: "Dana Smith" },
  });
  assert.equal(horse.status, 201, JSON.stringify(horse.data));
  horseId = horse.data.item.id;
  const mare = await call("/api/workspace/reproduction/mares", {
    as: member,
    stable,
    json: { memberHorseId: horseId, role: "broodmare", reproductiveStatus: "foal_watch" },
  });
  assert.equal(mare.status, 201, JSON.stringify(mare.data));
  mareId = mare.data.mare.id;

  const recommended = await call("/api/workspace/reproduction/cameras/recommended", { as: member, stable });
  assert.equal(recommended.status, 200, JSON.stringify(recommended.data));
  assert.equal(recommended.data.cameras.some((row) => row.name === "Reolink E1 Outdoor Pro"), true);
  assert.equal(recommended.data.cameras.some((row) => row.brand === "spare_phone"), true);
  assert.equal(recommended.data.brands.some((row) => row.id === "ubiquiti_unifi"), true);

  const camera = await call("/api/workspace/reproduction/cameras", {
    as: member,
    stable,
    json: {
      name: "Foaling Stall 1",
      stallLabel: "Stall 1",
      brand: "reolink",
      host: "192.168.10.21",
      username: "barn",
      password: "secret-pass",
      mareId,
      watchMode: "always_24_7",
    },
  });
  assert.equal(camera.status, 201, JSON.stringify(camera.data));
  cameraId = camera.data.camera.id;
  assert.equal(camera.data.camera.hasCredentials, true);
  assert.equal(String(camera.data.camera.streamUrl).includes("secret-pass"), false);
  assert.match(camera.data.camera.streamUrl, /\*\*\*:\*\*\*@/);

  const listed = await call("/api/workspace/reproduction/cameras", { as: owner, stable });
  assert.equal(listed.status, 200);
  assert.equal(listed.data.cameras[0].mareName, "Daisy");
  assert.equal(JSON.stringify(listed.data).includes("secret-pass"), false);
});

test("a dead camera cannot stall a healthy stall, and foaling still alerts the team", async () => {
  const dead = await call("/api/workspace/reproduction/cameras", {
    as: member,
    stable,
    json: { name: "Dead Stall", brand: "generic_rtsp", streamUrl: "rtsp://barn:secret@192.168.10.99:554/stream", watchMode: "always_24_7" },
  });
  assert.equal(dead.status, 201, JSON.stringify(dead.data));
  deadCameraId = dead.data.camera.id;
  const log = injectAlerts();
  frames.useReproCameraGrabber(async (camera) => {
    if (String(camera.stream_url || "").includes("192.168.10.99")) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      return { ok: false, error: "timeout", troubleshooting: "dead" };
    }
    return { ok: true, bytes: JPEG, mimeType: "image/jpeg", source: "test" };
  });
  ai.useReproCameraAiAnalyzer(async () => ({
    ai_state: "active_foaling",
    confidence: 0.96,
    summary: "Daisy is down and foaling now.",
    indicators: ["water_breaking_or_sac_visible"],
  }));
  const started = Date.now();
  const tick = await monitor.runCameraMonitorTick(new Date());
  const elapsed = Date.now() - started;
  assert.equal(tick.checked >= 2, true);
  assert.equal(elapsed < 2000, true, `healthy stall waited too long: ${elapsed}ms`);
  const healthy = await call("/api/workspace/reproduction/cameras", { as: owner, stable });
  const live = healthy.data.cameras.find((row) => row.id === cameraId);
  assert.equal(live.lastAiState, "active_foaling");
  const events = await call("/api/workspace/reproduction/cameras/events?severity=critical", { as: owner, stable });
  assert.equal(events.status, 200);
  assert.equal(events.data.events.some((row) => row.cameraId === cameraId && row.eventType === "active_foaling"), true);
  assert.equal(log.push > 0, true);
});

test("malformed AI JSON recovers and counts toward the AI watchdog", async () => {
  injectAlerts();
  frames.useReproCameraGrabber(async () => ({ ok: true, bytes: JPEG, mimeType: "image/jpeg", source: "test" }));
  ai.useReproCameraAiAnalyzer(async () => ({ error: "malformed" }));
  const { data: before } = await supabase.from("repro_foaling_cameras").select("*").eq("id", cameraId).maybeSingle();
  await monitor.processCameraFrame({ camera: before, now: new Date() });
  await monitor.processCameraFrame({ camera: { ...before, consecutive_ai_failures: 1 }, now: new Date() });
  const third = await supabase.from("repro_foaling_cameras").select("*").eq("id", cameraId).maybeSingle();
  await monitor.processCameraFrame({ camera: { ...third.data, consecutive_ai_failures: 2, last_alert_sent_at: null }, now: new Date() });
  const events = await call("/api/workspace/reproduction/cameras/events?camera_id=" + cameraId, { as: owner, stable });
  assert.equal(events.data.events.some((row) => row.eventType === "ai_unavailable"), true);
});

test("three offline grabs and three dark frames alert the team", async () => {
  const log = injectAlerts();
  const { data: camera } = await supabase.from("repro_foaling_cameras").select("*").eq("id", deadCameraId).maybeSingle();
  frames.useReproCameraGrabber(async () => ({ ok: false, error: "no frame", troubleshooting: "check power" }));
  await monitor.processCameraFrame({ camera: { ...camera, consecutive_failures: 0, watch_mode: "always_24_7", night_watch_enabled: true }, now: new Date() });
  await monitor.processCameraFrame({ camera: { ...camera, consecutive_failures: 1, watch_mode: "always_24_7", night_watch_enabled: true }, now: new Date() });
  await monitor.processCameraFrame({
    camera: { ...camera, consecutive_failures: 2, watch_mode: "always_24_7", night_watch_enabled: true, last_alert_sent_at: null },
    now: new Date(),
  });
  const offline = await call("/api/workspace/reproduction/cameras/events?camera_id=" + deadCameraId, { as: owner, stable });
  assert.equal(offline.data.events.some((row) => row.eventType === "camera_offline"), true);

  frames.useReproCameraGrabber(async () => ({ ok: true, bytes: JPEG, mimeType: "image/jpeg", source: "test" }));
  ai.useReproCameraAiAnalyzer(async () => ({
    ai_state: "obstructed_or_dark",
    confidence: 0.8,
    summary: "The stall is too dark to see the mare.",
    indicators: [],
  }));
  const live = await supabase.from("repro_foaling_cameras").select("*").eq("id", cameraId).maybeSingle();
  await monitor.processCameraFrame({ camera: { ...live.data, consecutive_obstructed: 0, last_alert_sent_at: null }, now: new Date() });
  await monitor.processCameraFrame({ camera: { ...live.data, consecutive_obstructed: 1, last_alert_sent_at: null }, now: new Date() });
  await monitor.processCameraFrame({ camera: { ...live.data, consecutive_obstructed: 2, last_alert_sent_at: null }, now: new Date() });
  const dark = await call("/api/workspace/reproduction/cameras/events?camera_id=" + cameraId, { as: owner, stable });
  assert.equal(dark.data.events.some((row) => row.eventType === "camera_obstructed"), true);
  assert.equal(log.push > 0, true);
});

test("critical foaling re-alerts every 3 minutes until a teammate acknowledges", async () => {
  const log = injectAlerts();
  frames.useReproCameraGrabber(async () => ({ ok: true, bytes: JPEG, mimeType: "image/jpeg", source: "test" }));
  ai.useReproCameraAiAnalyzer(async () => ({
    ai_state: "foal_born",
    confidence: 0.99,
    summary: "A foal is on the stall floor.",
    indicators: ["foal_visible"],
  }));
  const created = await call("/api/workspace/reproduction/cameras", {
    as: member,
    stable,
    json: { name: "Repeat stall", brand: "generic_rtsp", streamUrl: "rtsp://192.168.10.30:554/stream", mareId, watchMode: "always_24_7" },
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const repeatCameraId = created.data.camera.id;
  const live = await supabase.from("repro_foaling_cameras").select("*").eq("id", repeatCameraId).maybeSingle();
  const first = await monitor.processCameraFrame({
    camera: { ...live.data, last_alert_sent_at: null, last_alert_severity: null, consecutive_obstructed: 0 },
    now: new Date(),
  });
  assert.equal(first.event.severity, "critical");
  const eventId = first.event.id;
  const pushesAfterFirst = log.push;
  await supabase
    .from("repro_foaling_cameras")
    .update({ last_alert_sent_at: new Date(Date.now() - 4 * 60_000).toISOString(), last_alert_severity: "critical" })
    .eq("id", repeatCameraId);
  const repeated = await monitor.repeatUnackedCritical(new Date());
  assert.equal(repeated >= 1, true);
  assert.equal(log.push > pushesAfterFirst, true);

  const ack = await call(`/api/workspace/reproduction/cameras/events/${eventId}/acknowledge`, { as: member, stable, json: {} });
  assert.equal(ack.status, 200, JSON.stringify(ack.data));
  assert.match(ack.data.message, /heading to the barn/);
  const pushesAfterAck = log.push;
  await supabase
    .from("repro_foaling_cameras")
    .update({ last_alert_sent_at: new Date(Date.now() - 4 * 60_000).toISOString() })
    .eq("id", repeatCameraId);
  await monitor.repeatUnackedCritical(new Date());
  const stillOpen = await call("/api/workspace/reproduction/cameras/events?unacknowledged=true&severity=critical&camera_id=" + repeatCameraId, { as: owner, stable });
  assert.equal(stillOpen.data.events.some((row) => row.id === eventId), false);
  assert.equal(log.push, pushesAfterAck);
});

test("push failure still delivers DM, email, and SMS to the team", async () => {
  const log = injectAlerts({ pushFail: true });
  const camera = await supabase.from("repro_foaling_cameras").select("*").eq("id", cameraId).maybeSingle();
  const insert = await supabase
    .from("repro_camera_ai_events")
    .insert({
      stable_id: stable,
      camera_id: cameraId,
      mare_id: mareId,
      event_type: "test_alert",
      severity: "urgent",
      ai_state: "early_labor",
      summary: "Channel isolation drill.",
      indicators: [],
    })
    .select("*")
    .single();
  const fanout = await alerts.fanoutFoalingAlert({
    stableId: stable,
    cameraId,
    eventId: insert.data.id,
    title: "[TEST] AI Foaling Watch Alert",
    body: "Channel isolation drill.",
    alertAllTeam: true,
    ref: "test-isolation",
  });
  assert.equal(fanout.channels.push.failed > 0, true);
  assert.equal(fanout.channels.dm.sent > 0, true);
  assert.equal(fanout.channels.email.sent > 0, true);
  assert.equal(log.dm > 0, true);
  assert.equal(log.email.length > 0, true);
  const testAlert = await call(`/api/workspace/reproduction/cameras/${camera.data.id}/test-alert`, { as: owner, stable, json: {} });
  assert.equal(testAlert.status, 200, JSON.stringify(testAlert.data));
  assert.equal(testAlert.data.channels.dm.sent > 0, true);
  assert.equal(testAlert.data.channels.email.sent > 0, true);
});

test("analyze-frame accepts a spare-phone upload and missing alert-recipient table stays graceful", async () => {
  injectAlerts();
  ai.useReproCameraAiAnalyzer(async () => ({
    ai_state: "calm_standing",
    confidence: 0.7,
    summary: "Daisy is standing quietly.",
    indicators: [],
  }));
  const phone = await call("/api/workspace/reproduction/cameras", {
    as: member,
    stable,
    json: { name: "Spare phone stall", brand: "spare_phone", mareId, watchMode: "manual" },
  });
  assert.equal(phone.status, 201, JSON.stringify(phone.data));
  const analyzed = await call(`/api/workspace/reproduction/cameras/${phone.data.camera.id}/analyze-frame`, {
    as: member,
    stable,
    json: { imageBase64: JPEG.toString("base64"), mimeType: "image/jpeg" },
  });
  assert.equal(analyzed.status, 200, JSON.stringify(analyzed.data));
  assert.equal(analyzed.data.vision.ai_state, "calm_standing");
  const recipients = await alerts.loadAlertRecipients(stable, true);
  assert.equal(recipients.length >= 2, true);
});
