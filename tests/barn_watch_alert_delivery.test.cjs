const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const webpush = require("web-push");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
process.env.BARN_WATCH_TOKEN_SECRET = "barn-watch-test-secret";
delete process.env.FEATURE_BARN_WATCH;
delete process.env.VAPID_PUBLIC_KEY;
delete process.env.VAPID_PRIVATE_KEY;

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const barnWatch = require("../dist/lib/barnWatch");
const barnWatchCalls = require("../dist/lib/barnWatchCalls");
const barnWatchMonitor = require("../dist/lib/barnWatchMonitor");
const barnWatchDevices = require("../dist/lib/barnWatchDevices");
const barnWatchIngest = require("../dist/lib/barnWatchIngest");
const barnWatchEscalation = require("../dist/lib/barnWatchEscalation");
const barnWatchWatchdog = require("../dist/lib/barnWatchWatchdog");
const barnWatchPush = require("../dist/lib/barnWatchPush");
const barnWatchDryRun = require("../dist/lib/barnWatchDryRun");
const heartbeatStore = require("../dist/lib/barnWatchHeartbeatStore");
const push = require("../dist/lib/push");
const barnWatchAlertClaim = require("../dist/lib/barnWatchAlertClaim");
const barnWatchEventStore = require("../dist/lib/barnWatchEventStore");

const owner = "a1111111-1111-4111-8111-111111111111";
const manager = "b2222222-2222-4222-8222-222222222222";
const member = "c3333333-3333-4333-8333-333333333333";

let database, db, server, origin, barnId;
let ownerToken, managerToken, memberToken;
const tokens = [];

async function resetAll() {
  await barnWatch.resetBarnWatchState();
  barnWatchCalls.resetBarnWatchCalls();
  barnWatchMonitor.resetBarnWatchMonitor();
  barnWatchDevices.resetBarnWatchDevices();
  barnWatchIngest.resetBarnWatchIngest();
  barnWatchEscalation.resetBarnWatchEscalation();
  barnWatchWatchdog.resetBarnWatchWatchdog();
  barnWatchPush.resetBarnWatchPush();
  heartbeatStore.resetBarnWatchHeartbeatStore();
  push.resetPush();
}

async function camerasJson(map) {
  process.env.BARN_CAMERAS_JSON = JSON.stringify(map);
  await resetAll();
}

async function armFoaling(camera = "stall-1") {
  const saved = await call(`/api/barns/${barnId}/cameras/${camera}/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { mode: "foaling", sensitivity: "high" },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, email] of [
    [owner, "owner-delivery@example.test"],
    [manager, "manager-delivery@example.test"],
    [member, "member-delivery@example.test"],
  ]) {
    await db.query("insert into auth.users(id, email) values ($1, $2)", [id, email]);
    await db.query("update accounts set email=$2, first_name=$3, last_name='Watch', phone_e164=$4 where id=$1", [
      id,
      email,
      email.split("@")[0],
      id === owner ? "+15555550100" : id === manager ? "+15555550101" : "+15555550102",
    ]);
  }
  barnId = (await db.query("insert into member_stables(name, owner_id) values ('Watch Barn', $1) returning id", [owner])).rows[0].id;
  await db.query(
    "insert into stable_memberships(stable_id, user_id, display_name, role) values ($1,$2,'Owner','owner'), ($1,$3,'Manager','manager'), ($1,$4,'Member','member')",
    [barnId, owner, manager, member],
  );
  ownerToken = auth.createSession({ id: owner, username: "owner-delivery@example.test", displayName: "Owner", role: "member", email: "owner-delivery@example.test" });
  managerToken = auth.createSession({ id: manager, username: "manager-delivery@example.test", displayName: "Manager", role: "member", email: "manager-delivery@example.test" });
  memberToken = auth.createSession({ id: member, username: "member-delivery@example.test", displayName: "Member", role: "member", email: "member-delivery@example.test" });
  tokens.push(ownerToken, managerToken, memberToken);
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  for (const token of tokens) auth.destroySession(token);
  delete process.env.FEATURE_BARN_WATCH;
  delete process.env.FEATURE_BARN_WATCH_CALLS;
  delete process.env.BARN_CAMERAS_JSON;
  delete process.env.BARN_WATCH_DEVICE_KEYS_JSON;
  delete process.env.ESCALATION_SECONDS;
  delete process.env.TELNYX_API_KEY;
  delete process.env.TELNYX_FROM_NUMBER;
  delete process.env.TELNYX_CONNECTION_ID;
  delete process.env.TELNYX_MESSAGING_PROFILE_ID;
  delete process.env.PUSH_VAPID_PUBLIC_KEY;
  delete process.env.PUSH_VAPID_PRIVATE_KEY;
  barnWatchEscalation.useBarnWatchEscalationFetch(null);
  barnWatchCalls.useBarnWatchCallFetch(null);
  await resetAll();
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, { method = "GET", token, body, headers } = {}) {
  const response = await fetch(origin + path, {
    method,
    headers: {
      ...(token ? { Authorization: "Bearer " + token } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...headers,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: response.status, data, text };
}

test("Barn Watch push reaches devices saved through the app subscribe flow and survives a memory reset", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  const keys = webpush.generateVAPIDKeys();
  process.env.PUSH_VAPID_PUBLIC_KEY = keys.publicKey;
  process.env.PUSH_VAPID_PRIVATE_KEY = keys.privateKey;
  await camerasJson({ [barnId]: [{ id: "stall-1", name: "Foaling stall" }] });
  await armFoaling();
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  const endpoint = "https://fcm.googleapis.com/fcm/send/barn-watch-app-sub";
  const saved = await call("/api/notifications/push/subscribe", {
    method: "POST",
    token: ownerToken,
    body: { endpoint, keys: { p256dh: "B".repeat(87), auth: "a".repeat(22) } },
  });
  assert.equal(saved.status, 201, JSON.stringify(saved.data));
  barnWatchPush.resetBarnWatchPush();
  assert.equal(barnWatchPush.pushSubscriptionsFor(owner).length, 0);

  const pushed = [];
  const originalSend = barnWatchPush.barnWatchPushSender.send;
  barnWatchPush.barnWatchPushSender.send = async (target, payload) => {
    pushed.push({ endpoint: target.endpoint, payload: JSON.parse(payload) });
  };
  try {
    const created = await call("/api/barn-watch/device/events", {
      method: "POST",
      headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
      body: { id: "push-app-1", ts: "2027-01-01T11:00:00.000Z", camera: "stall-1", type: "up_down", severity: "warning", details: {} },
    });
    assert.equal(created.status, 200, JSON.stringify(created.data));
    assert.equal(created.data.deliveryOk, true);
    assert.equal(pushed.some((row) => row.endpoint === endpoint), true);
    const attempts = await call(`/api/barns/${barnId}/watch-events/${created.data.eventId}/attempts`, { token: ownerToken });
    assert.equal(attempts.status, 200, JSON.stringify(attempts.data));
    assert.equal(attempts.data.attempts.some((row) => row.channel === "push" && row.recipientUserId === owner && row.status === "sent"), true);
    assert.equal(attempts.data.attempts.some((row) => row.channel === "push" && row.status === "no_subscription" && row.recipientUserId === owner), false);
  } finally {
    barnWatchPush.barnWatchPushSender.send = originalSend;
  }
});

test("calls fall back to barn members when the on-call list is empty", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  delete process.env.PUSH_VAPID_PUBLIC_KEY;
  delete process.env.PUSH_VAPID_PRIVATE_KEY;
  barnWatchPush.resetBarnWatchPush();
  push.resetPush();
  process.env.FEATURE_BARN_WATCH_CALLS = "on";
  process.env.TELNYX_API_KEY = "test-telnyx";
  process.env.TELNYX_FROM_NUMBER = "+15555550999";
  process.env.TELNYX_CONNECTION_ID = "conn-test";
  process.env.TELNYX_MESSAGING_PROFILE_ID = "profile-test";
  process.env.ESCALATION_SECONDS = "1";
  await camerasJson({ [barnId]: [{ id: "stall-1", name: "Foaling stall" }] });
  await armFoaling();
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  assert.deepEqual(await barnWatch.getOnCallList(barnId), []);

  const placed = [];
  barnWatchEscalation.useBarnWatchEscalationFetch(async (url, init) => {
    placed.push({ url: String(url), body: JSON.parse(String(init.body || "{}")) });
    if (String(url).endsWith("/v2/calls")) {
      return new Response(JSON.stringify({ data: { call_control_id: "cc-fallback" } }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ data: { id: "msg-fallback" } }), { status: 200, headers: { "Content-Type": "application/json" } });
  });

  const dry = await barnWatchDryRun.runBarnWatchDryRun({ barnId, cameraId: "stall-1", type: "down_long", severity: "critical" });
  assert.equal(dry.ok, true, JSON.stringify(dry.steps));
  assert.equal(dry.payloads.call && String(dry.payloads.call.to).startsWith("+1555555"), true);
  assert.match(dry.steps.find((step) => step.name === "call_payload").detail, /live recipient resolution/);

  const created = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body: { ts: "2027-01-01T12:00:00.000Z", camera: "stall-1", type: "down_long", severity: "critical", details: { seconds: 180 } },
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  await sleep(1200);
  assert.equal(placed.some((row) => row.url.endsWith("/v2/messages")), true);
  await sleep(1200);
  const calls = placed.filter((row) => row.url.endsWith("/v2/calls"));
  assert.equal(calls.length >= 1, true);
  assert.equal(["+15555550100", "+15555550101", "+15555550102"].includes(calls[0].body.to), true);
});

test("alert handler errors are logged, recorded, and returned instead of swallowed", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  delete process.env.PUSH_VAPID_PUBLIC_KEY;
  delete process.env.PUSH_VAPID_PRIVATE_KEY;
  barnWatchPush.resetBarnWatchPush();
  push.resetPush();
  await camerasJson({ [barnId]: [{ id: "stall-1", name: "Foaling stall" }] });
  await armFoaling();
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  const originalMembers = barnWatch.barnWatchMemberIds;
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => {
    warnings.push(args);
  };
  barnWatch.barnWatchMemberIds = async () => {
    throw new Error("forced-audience");
  };
  try {
    const created = await call("/api/barn-watch/device/events", {
      method: "POST",
      headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
      body: { id: "fail-1", ts: "2027-01-01T13:00:00.000Z", camera: "stall-1", type: "down_long", severity: "critical", details: {} },
    });
    assert.equal(created.status, 503, JSON.stringify(created.data));
    assert.equal(created.data.deliveryOk, false);
    assert.equal(created.data.deliveryError, "alert_delivery_failed");
    assert.equal(typeof created.data.eventId, "string");
    const logged = warnings.find((args) => String(args[0]).includes("alert delivery failed"));
    assert.equal(Boolean(logged), true);
    assert.equal(logged[1].barnId, barnId);
    assert.equal(logged[1].cameraId, "stall-1");
    assert.equal(logged[1].eventId, created.data.eventId);
    const attempts = await call(`/api/barns/${barnId}/watch-events/${created.data.eventId}/attempts`, { token: ownerToken });
    assert.equal(attempts.status, 200, JSON.stringify(attempts.data));
    assert.equal(attempts.data.attempts.some((row) => row.status === "failed"), true);
    const stored = (await db.query("select status from barn_watch_alert_attempts where event_id=$1 and status='failed'", [created.data.eventId])).rows;
    assert.equal(stored.length >= 1, true);

    barnWatch.barnWatchMemberIds = originalMembers;
    const retry = await call("/api/barn-watch/device/events", {
      method: "POST",
      headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
      body: { id: "fail-1", ts: "2027-01-01T13:00:00.000Z", camera: "stall-1", type: "down_long", severity: "critical", details: {} },
    });
    assert.equal(retry.status, 200, JSON.stringify(retry.data));
    assert.equal(retry.data.duplicate, true);
    assert.equal(retry.data.retried, true);
    assert.equal(retry.data.deliveryOk, true);
  } finally {
    barnWatch.barnWatchMemberIds = originalMembers;
    console.warn = originalWarn;
  }
});

test("older camera events route surfaces fan-out failure", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  await camerasJson({
    [barnId]: [{ id: "stall-1", name: "Foaling stall" }],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  await call(`/api/barns/${barnId}/cameras/stall-1/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { mode: "foaling", sensitivity: "high" },
  });
  const originalRecipients = barnWatchMonitor.recipientsFor;
  barnWatchMonitor.recipientsFor = async () => {
    throw new Error("forced-fanout");
  };
  try {
    const created = await call(`/api/barns/${barnId}/cameras/stall-1/events`, {
      method: "POST",
      headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
      body: { type: "foaling", confidence: 0.99, at: "2027-01-01T14:00:00.000Z" },
    });
    assert.equal(created.status, 503, JSON.stringify(created.data));
    assert.equal(created.data.accepted, true);
    assert.equal(created.data.deliveryOk, false);
  } finally {
    barnWatchMonitor.recipientsFor = originalRecipients;
  }
});

test("partial failure retry sends only to recipient/channel pairs that failed", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  const keys = webpush.generateVAPIDKeys();
  process.env.PUSH_VAPID_PUBLIC_KEY = keys.publicKey;
  process.env.PUSH_VAPID_PRIVATE_KEY = keys.privateKey;
  await camerasJson({ [barnId]: [{ id: "stall-1", name: "Foaling stall" }] });
  await armFoaling();
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  const ownerEndpoint = "https://fcm.googleapis.com/fcm/send/barn-watch-owner-partial";
  const managerEndpoint = "https://fcm.googleapis.com/fcm/send/barn-watch-manager-partial";
  assert.equal((await call("/api/notifications/push/subscribe", {
    method: "POST",
    token: ownerToken,
    body: { endpoint: ownerEndpoint, keys: { p256dh: "B".repeat(87), auth: "a".repeat(22) } },
  })).status, 201);
  assert.equal((await call("/api/notifications/push/subscribe", {
    method: "POST",
    token: managerToken,
    body: { endpoint: managerEndpoint, keys: { p256dh: "C".repeat(87), auth: "b".repeat(22) } },
  })).status, 201);

  const sends = [];
  let failManager = true;
  const originalSend = barnWatchPush.barnWatchPushSender.send;
  barnWatchPush.barnWatchPushSender.send = async (target) => {
    sends.push(target.endpoint);
    if (failManager && target.endpoint === managerEndpoint) {
      const error = new Error("manager-push-down");
      error.statusCode = 500;
      throw error;
    }
  };
  try {
    const created = await call("/api/barn-watch/device/events", {
      method: "POST",
      headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
      body: { id: "partial-1", ts: "2027-01-01T16:00:00.000Z", camera: "stall-1", type: "up_down", severity: "warning", details: {} },
    });
    assert.equal(created.status, 503, JSON.stringify(created.data));
    assert.equal(created.data.deliveryOk, false);
    const ownerFirst = sends.filter((endpoint) => endpoint === ownerEndpoint).length;
    const managerFirst = sends.filter((endpoint) => endpoint === managerEndpoint).length;
    assert.equal(ownerFirst, 1);
    assert.equal(managerFirst >= 1, true);

    failManager = false;
    const retry = await call("/api/barn-watch/device/events", {
      method: "POST",
      headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
      body: { id: "partial-1", ts: "2027-01-01T16:00:00.000Z", camera: "stall-1", type: "up_down", severity: "warning", details: {} },
    });
    assert.equal(retry.status, 200, JSON.stringify(retry.data));
    assert.equal(retry.data.duplicate, true);
    assert.equal(retry.data.retried, true);
    assert.equal(retry.data.deliveryOk, true);
    assert.equal(sends.filter((endpoint) => endpoint === ownerEndpoint).length, ownerFirst);
    assert.equal(sends.filter((endpoint) => endpoint === managerEndpoint).length, managerFirst + 1);
  } finally {
    barnWatchPush.barnWatchPushSender.send = originalSend;
  }
});

test("concurrent retries send each failed recipient/channel pair once", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  const keys = webpush.generateVAPIDKeys();
  process.env.PUSH_VAPID_PUBLIC_KEY = keys.publicKey;
  process.env.PUSH_VAPID_PRIVATE_KEY = keys.privateKey;
  await camerasJson({ [barnId]: [{ id: "stall-1", name: "Foaling stall" }] });
  await armFoaling();
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  const ownerEndpoint = "https://fcm.googleapis.com/fcm/send/barn-watch-owner-concurrent";
  const managerEndpoint = "https://fcm.googleapis.com/fcm/send/barn-watch-manager-concurrent";
  assert.equal((await call("/api/notifications/push/subscribe", {
    method: "POST",
    token: ownerToken,
    body: { endpoint: ownerEndpoint, keys: { p256dh: "B".repeat(87), auth: "a".repeat(22) } },
  })).status, 201);
  assert.equal((await call("/api/notifications/push/subscribe", {
    method: "POST",
    token: managerToken,
    body: { endpoint: managerEndpoint, keys: { p256dh: "C".repeat(87), auth: "b".repeat(22) } },
  })).status, 201);

  const sends = [];
  let failManager = true;
  const originalSend = barnWatchPush.barnWatchPushSender.send;
  barnWatchPush.barnWatchPushSender.send = async (target) => {
    sends.push(target.endpoint);
    await sleep(40);
    if (failManager && target.endpoint.includes("manager")) {
      const error = new Error("manager-push-down");
      error.statusCode = 500;
      throw error;
    }
  };
  try {
    const created = await call("/api/barn-watch/device/events", {
      method: "POST",
      headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
      body: { id: "concurrent-1", ts: "2027-01-01T18:00:00.000Z", camera: "stall-1", type: "up_down", severity: "warning", details: {} },
    });
    assert.equal(created.status, 503, JSON.stringify(created.data));
    const ownerFirst = sends.filter((endpoint) => endpoint === ownerEndpoint).length;
    const managerFirst = sends.filter((endpoint) => endpoint === managerEndpoint).length;
    assert.equal(ownerFirst, 1);
    assert.equal(managerFirst >= 1, true);

    failManager = false;
    const body = { id: "concurrent-1", ts: "2027-01-01T18:00:00.000Z", camera: "stall-1", type: "up_down", severity: "warning", details: {} };
    const retries = await Promise.all([
      call("/api/barn-watch/device/events", { method: "POST", headers: { "X-Barn-Watch-Device-Key": "device-secret-1" }, body }),
      call("/api/barn-watch/device/events", { method: "POST", headers: { "X-Barn-Watch-Device-Key": "device-secret-1" }, body }),
    ]);
    assert.equal(retries.some((row) => row.data && row.data.duplicate === true), true);
    assert.equal(sends.filter((endpoint) => endpoint === ownerEndpoint).length, ownerFirst);
    assert.equal(sends.filter((endpoint) => endpoint === managerEndpoint).length, managerFirst + 1);
    const claims = (await db.query(
      "select channel, recipient_user_id, status from barn_watch_alert_claims where event_id=$1 and channel='push'",
      [created.data.eventId],
    )).rows;
    assert.equal(claims.filter((row) => row.recipient_user_id === owner && row.status === "sent").length, 1);
    assert.equal(claims.filter((row) => row.recipient_user_id === manager && row.status === "sent").length, 1);
  } finally {
    barnWatchPush.barnWatchPushSender.send = originalSend;
  }
});

test("duplicate event post after full success sends nothing new", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  process.env.FEATURE_BARN_WATCH_CALLS = "on";
  process.env.TELNYX_API_KEY = "test-telnyx";
  process.env.TELNYX_FROM_NUMBER = "+15555550999";
  process.env.TELNYX_CONNECTION_ID = "conn-test";
  process.env.TELNYX_MESSAGING_PROFILE_ID = "profile-test";
  process.env.ESCALATION_SECONDS = "1";
  const keys = webpush.generateVAPIDKeys();
  process.env.PUSH_VAPID_PUBLIC_KEY = keys.publicKey;
  process.env.PUSH_VAPID_PRIVATE_KEY = keys.privateKey;
  await camerasJson({ [barnId]: [{ id: "stall-1", name: "Foaling stall" }] });
  await armFoaling();
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  const endpoint = "https://fcm.googleapis.com/fcm/send/barn-watch-success-dup";
  assert.equal((await call("/api/notifications/push/subscribe", {
    method: "POST",
    token: ownerToken,
    body: { endpoint, keys: { p256dh: "B".repeat(87), auth: "a".repeat(22) } },
  })).status, 201);

  const pushes = [];
  const placed = [];
  const originalSend = barnWatchPush.barnWatchPushSender.send;
  barnWatchPush.barnWatchPushSender.send = async (target) => {
    pushes.push(target.endpoint);
  };
  barnWatchEscalation.useBarnWatchEscalationFetch(async (url, init) => {
    placed.push({ url: String(url), body: JSON.parse(String(init.body || "{}")) });
    if (String(url).endsWith("/v2/calls")) {
      return new Response(JSON.stringify({ data: { call_control_id: "cc-dup" } }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ data: { id: "msg-dup" } }), { status: 200, headers: { "Content-Type": "application/json" } });
  });
  try {
    const created = await call("/api/barn-watch/device/events", {
      method: "POST",
      headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
      body: { id: "success-1", ts: "2027-01-01T17:00:00.000Z", camera: "stall-1", type: "down_long", severity: "critical", details: { seconds: 180 } },
    });
    assert.equal(created.status, 200, JSON.stringify(created.data));
    assert.equal(created.data.deliveryOk, true);
    await sleep(1200);
    await sleep(1200);
    const pushCount = pushes.length;
    const smsCount = placed.filter((row) => row.url.endsWith("/v2/messages")).length;
    const callCount = placed.filter((row) => row.url.endsWith("/v2/calls")).length;
    assert.equal(pushCount >= 1, true);
    assert.equal(smsCount >= 1, true);
    assert.equal(callCount >= 1, true);

    const duplicate = await call("/api/barn-watch/device/events", {
      method: "POST",
      headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
      body: { id: "success-1", ts: "2027-01-01T17:00:00.000Z", camera: "stall-1", type: "down_long", severity: "critical", details: { seconds: 180 } },
    });
    assert.equal(duplicate.status, 200, JSON.stringify(duplicate.data));
    assert.equal(duplicate.data.duplicate, true);
    assert.equal(duplicate.data.retried, undefined);
    await sleep(300);
    assert.equal(pushes.length, pushCount);
    assert.equal(placed.filter((row) => row.url.endsWith("/v2/messages")).length, smsCount);
    assert.equal(placed.filter((row) => row.url.endsWith("/v2/calls")).length, callCount);

    for (let i = 0; i < 40; i += 1) {
      const saved = (await db.query("select id from barn_watch_device_events where client_event_id=$1", ["success-1"])).rows;
      if (saved.length) break;
      await sleep(50);
    }
    barnWatch.forgetBarnWatchEventRuntime();
    barnWatchIngest.resetBarnWatchIngest();
    barnWatchEscalation.forgetBarnWatchEscalationRuntime();
    barnWatchCalls.resetBarnWatchCalls();
    barnWatchPush.resetBarnWatchPush();
    const afterRestart = await call("/api/barn-watch/device/events", {
      method: "POST",
      headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
      body: { id: "success-1", ts: "2027-01-01T17:00:00.000Z", camera: "stall-1", type: "down_long", severity: "critical", details: { seconds: 180 } },
    });
    assert.equal(afterRestart.status, 200, JSON.stringify(afterRestart.data));
    assert.equal(afterRestart.data.duplicate, true);
    assert.equal(afterRestart.data.retried, undefined);
    await sleep(300);
    assert.equal(pushes.length, pushCount);
    assert.equal(placed.filter((row) => row.url.endsWith("/v2/messages")).length, smsCount);
    assert.equal(placed.filter((row) => row.url.endsWith("/v2/calls")).length, callCount);
  } finally {
    barnWatchPush.barnWatchPushSender.send = originalSend;
  }
});

test("a push failure still lets in-app delivery finish", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  const keys = webpush.generateVAPIDKeys();
  process.env.PUSH_VAPID_PUBLIC_KEY = keys.publicKey;
  process.env.PUSH_VAPID_PRIVATE_KEY = keys.privateKey;
  await camerasJson({ [barnId]: [{ id: "stall-1", name: "Foaling stall" }] });
  await armFoaling();
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  const originalSend = barnWatchPush.barnWatchPushSender.send;
  barnWatchPush.barnWatchPushSender.send = async () => {
    throw new Error("push-down");
  };
  try {
    const created = await call("/api/barn-watch/device/events", {
      method: "POST",
      headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
      body: { ts: "2027-01-01T15:00:00.000Z", camera: "stall-1", type: "restless", severity: "warning", details: {} },
    });
    assert.equal(created.status, 503, JSON.stringify(created.data));
    assert.equal(created.data.deliveryOk, false);
    const ownerAlerts = (await db.query("select id from chat_alerts where user_id=$1 and kind='reproduction'", [owner])).rows;
    assert.equal(ownerAlerts.length >= 1, true);
  } finally {
    barnWatchPush.barnWatchPushSender.send = originalSend;
  }
});

test("dedupe restore loads the newest events and a read error still accepts the device event", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  delete process.env.PUSH_VAPID_PUBLIC_KEY;
  delete process.env.PUSH_VAPID_PRIVATE_KEY;
  await camerasJson({ [barnId]: [{ id: "stall-1", name: "Foaling stall" }] });
  await armFoaling();
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  await barnWatchEventStore.loadRecentBarnWatchEvents();
  const olderId = "11111111-1111-4111-8111-111111111111";
  const newerId = "22222222-2222-4222-8222-222222222222";
  await db.query(
    `insert into barn_watch_device_events (id, client_event_id, stable_id, camera_id, event_ts, type, severity, created_at)
     values ($1, 'old-dedupe', $3, 'stall-1', '2027-01-01T10:00:00.000Z', 'restless', 'warning', '2027-01-01T10:00:00.000Z'),
            ($2, 'new-dedupe', $3, 'stall-1', '2027-01-01T11:00:00.000Z', 'restless', 'warning', '2027-01-01T11:00:00.000Z')`,
    [olderId, newerId, barnId],
  );
  const recent = await barnWatchEventStore.loadRecentBarnWatchEvents();
  const newerIndex = recent.findIndex((row) => row.id === newerId);
  const olderIndex = recent.findIndex((row) => row.id === olderId);
  assert.equal(newerIndex >= 0 && olderIndex >= 0, true);
  assert.equal(newerIndex < olderIndex, true);

  barnWatch.forgetBarnWatchEventRuntime();
  barnWatchIngest.resetBarnWatchIngest();
  const errors = [];
  const originalError = console.error;
  console.error = (...args) => {
    errors.push(args);
  };
  barnWatchEventStore.forceBarnWatchRecentReadError(true);
  try {
    const created = await call("/api/barn-watch/device/events", {
      method: "POST",
      headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
      body: { id: "dedupe-fail-open", ts: "2027-01-01T19:00:00.000Z", camera: "stall-1", type: "restless", severity: "warning", details: {} },
    });
    assert.equal(created.status, 200, JSON.stringify(created.data));
    assert.equal(created.data.duplicate, false);
    assert.equal(typeof created.data.eventId, "string");
    const logged = errors.find((args) => String(args[0]).includes("device event dedupe restore failed"));
    assert.equal(Boolean(logged), true);
    assert.equal(logged[1].code, "forced_recent_read_error");
  } finally {
    console.error = originalError;
    barnWatchEventStore.forceBarnWatchRecentReadError(false);
  }
});

test("a claim RPC error is logged and falls back to the in-memory claim", async () => {
  const originalRpc = supabase.rpc;
  const errors = [];
  const originalError = console.error;
  console.error = (...args) => {
    errors.push(args);
  };
  supabase.rpc = async () => ({ data: null, error: { code: "57014", message: "statement timeout" } });
  try {
    const claimed = await barnWatchAlertClaim.claimBarnWatchAlertPair(barnId, "33333333-3333-4333-8333-333333333333", "push", owner);
    assert.equal(claimed, true);
    const logged = errors.find((args) => String(args[0]).includes("alert claim rpc failed"));
    assert.equal(Boolean(logged), true);
    assert.equal(logged[1].code, "57014");
    assert.equal(logged[1].channel, "push");
  } finally {
    supabase.rpc = originalRpc;
    console.error = originalError;
    barnWatchAlertClaim.resetBarnWatchAlertClaims();
  }
});

test("two concurrent deliveries place one call", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  process.env.FEATURE_BARN_WATCH_CALLS = "on";
  process.env.TELNYX_API_KEY = "test-telnyx";
  process.env.TELNYX_FROM_NUMBER = "+15555550999";
  process.env.TELNYX_CONNECTION_ID = "conn-test";
  process.env.TELNYX_MESSAGING_PROFILE_ID = "profile-test";
  process.env.ESCALATION_SECONDS = "1";
  delete process.env.PUSH_VAPID_PUBLIC_KEY;
  delete process.env.PUSH_VAPID_PRIVATE_KEY;
  await camerasJson({ [barnId]: [{ id: "stall-1", name: "Foaling stall" }] });
  await armFoaling();
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  const placed = [];
  barnWatchEscalation.useBarnWatchEscalationFetch(async (url, init) => {
    placed.push({ url: String(url), body: JSON.parse(String(init.body || "{}")) });
    if (String(url).endsWith("/v2/calls")) {
      await sleep(40);
      return new Response(JSON.stringify({ data: { call_control_id: "cc-concurrent" } }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ data: { id: "msg-concurrent" } }), { status: 200, headers: { "Content-Type": "application/json" } });
  });
  const body = { id: "call-concurrent-1", ts: "2027-01-01T20:00:00.000Z", camera: "stall-1", type: "down_long", severity: "critical", details: { seconds: 180 } };
  const results = await Promise.all([
    call("/api/barn-watch/device/events", { method: "POST", headers: { "X-Barn-Watch-Device-Key": "device-secret-1" }, body }),
    call("/api/barn-watch/device/events", { method: "POST", headers: { "X-Barn-Watch-Device-Key": "device-secret-1" }, body }),
  ]);
  assert.equal(results.some((row) => row.status === 200 || row.status === 503), true);
  await sleep(1200);
  await sleep(1200);
  assert.equal(placed.filter((row) => row.url.endsWith("/v2/calls")).length, 1);
});

async function armCallEscalation() {
  process.env.FEATURE_BARN_WATCH = "on";
  process.env.FEATURE_BARN_WATCH_CALLS = "on";
  process.env.TELNYX_API_KEY = "test-telnyx";
  process.env.TELNYX_FROM_NUMBER = "+15555550999";
  process.env.TELNYX_CONNECTION_ID = "conn-test";
  process.env.TELNYX_MESSAGING_PROFILE_ID = "profile-test";
  process.env.ESCALATION_SECONDS = "1";
  process.env.BARN_WATCH_CALL_ROUNDS = "3";
  delete process.env.PUSH_VAPID_PUBLIC_KEY;
  delete process.env.PUSH_VAPID_PRIVATE_KEY;
  await camerasJson({ [barnId]: [{ id: "stall-1", name: "Foaling stall" }] });
  await armFoaling();
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-1" });
  assert.equal((await call(`/api/barns/${barnId}/watch-oncall`, {
    method: "PUT",
    token: ownerToken,
    body: { userIds: [owner] },
  })).status, 200);
}

test("an unacknowledged alert calls the same person again in rounds 2 and 3", async () => {
  await armCallEscalation();
  const placed = [];
  barnWatchEscalation.useBarnWatchEscalationFetch(async (url, init) => {
    placed.push({ url: String(url), body: JSON.parse(String(init.body || "{}")) });
    if (String(url).endsWith("/v2/calls")) {
      return new Response(JSON.stringify({ data: { call_control_id: "cc-round-" + placed.filter((row) => row.url.endsWith("/v2/calls")).length } }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ data: { id: "msg-round" } }), { status: 200, headers: { "Content-Type": "application/json" } });
  });
  const created = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body: { id: "call-rounds-1", ts: "2027-01-01T21:00:00.000Z", camera: "stall-1", type: "down_long", severity: "critical", details: { seconds: 180 } },
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  await sleep(1200);
  await sleep(1200);
  assert.equal(placed.filter((row) => row.url.endsWith("/v2/calls")).length, 1);
  await barnWatchCalls.handleBarnWatchCallEvent("call.hangup", { call_control_id: "cc-round-1" });
  await sleep(50);
  assert.equal(placed.filter((row) => row.url.endsWith("/v2/calls")).length, 2);
  await barnWatchCalls.handleBarnWatchCallEvent("call.hangup", { call_control_id: "cc-round-2" });
  await sleep(50);
  const calls = placed.filter((row) => row.url.endsWith("/v2/calls"));
  assert.equal(calls.length, 3);
  assert.equal(calls.every((row) => row.body.to === "+15555550100"), true);
});

test("two concurrent workers still place exactly one call per round", async () => {
  await armCallEscalation();
  const placed = [];
  barnWatchEscalation.useBarnWatchEscalationFetch(async (url, init) => {
    placed.push({ url: String(url), body: JSON.parse(String(init.body || "{}")) });
    if (String(url).endsWith("/v2/calls")) {
      await sleep(40);
      return new Response(JSON.stringify({ data: { call_control_id: "cc-worker-" + placed.filter((row) => row.url.endsWith("/v2/calls")).length } }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ data: { id: "msg-worker" } }), { status: 200, headers: { "Content-Type": "application/json" } });
  });
  const created = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body: { id: "call-rounds-concurrent", ts: "2027-01-01T21:10:00.000Z", camera: "stall-1", type: "down_long", severity: "critical", details: { seconds: 180 } },
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  await sleep(1200);
  await sleep(1200);
  assert.equal(placed.filter((row) => row.url.endsWith("/v2/calls")).length, 1);
  const state = barnWatchCalls.barnWatchEscalation(created.data.eventId);
  state.callControlId = null;
  state.callingUserId = null;
  await Promise.all([
    barnWatchCalls.escalate(created.data.eventId),
    barnWatchCalls.escalate(created.data.eventId),
  ]);
  assert.equal(placed.filter((row) => row.url.endsWith("/v2/calls")).length, 2);
});

test("acknowledging the alert stops later call rounds", async () => {
  await armCallEscalation();
  const placed = [];
  barnWatchEscalation.useBarnWatchEscalationFetch(async (url, init) => {
    placed.push({ url: String(url), body: JSON.parse(String(init.body || "{}")) });
    if (String(url).endsWith("/v2/calls")) {
      return new Response(JSON.stringify({ data: { call_control_id: "cc-ack-round" } }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ data: { id: "msg-ack-round" } }), { status: 200, headers: { "Content-Type": "application/json" } });
  });
  const created = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body: { id: "call-rounds-ack", ts: "2027-01-01T21:20:00.000Z", camera: "stall-1", type: "down_long", severity: "critical", details: { seconds: 180 } },
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  await sleep(1200);
  await sleep(1200);
  assert.equal(placed.filter((row) => row.url.endsWith("/v2/calls")).length, 1);
  assert.equal((await call(`/api/barns/${barnId}/watch-events/${created.data.eventId}/ack`, {
    method: "POST",
    token: ownerToken,
    body: {},
  })).status, 200);
  await barnWatchCalls.handleBarnWatchCallEvent("call.hangup", { call_control_id: "cc-ack-round" });
  await sleep(1200);
  assert.equal(placed.filter((row) => row.url.endsWith("/v2/calls")).length, 1);
});

test("watching restored respects the push opt-out", async () => {
  process.env.FEATURE_BARN_WATCH = "on";
  const keys = webpush.generateVAPIDKeys();
  process.env.PUSH_VAPID_PUBLIC_KEY = keys.publicKey;
  process.env.PUSH_VAPID_PRIVATE_KEY = keys.privateKey;
  await camerasJson({ [barnId]: [{ id: "stall-1", name: "Foaling stall" }] });
  await armFoaling();
  assert.equal((await call(`/api/barns/${barnId}/watch-alerts/me`, {
    method: "PUT",
    token: ownerToken,
    body: { inApp: true, push: false, sms: true, email: true, call: true },
  })).status, 200);
  const ownerEndpoint = "https://fcm.googleapis.com/fcm/send/barn-watch-online-owner";
  const managerEndpoint = "https://fcm.googleapis.com/fcm/send/barn-watch-online-manager";
  assert.equal((await call("/api/notifications/push/subscribe", {
    method: "POST",
    token: ownerToken,
    body: { endpoint: ownerEndpoint, keys: { p256dh: "B".repeat(87), auth: "a".repeat(22) } },
  })).status, 201);
  assert.equal((await call("/api/notifications/push/subscribe", {
    method: "POST",
    token: managerToken,
    body: { endpoint: managerEndpoint, keys: { p256dh: "C".repeat(87), auth: "b".repeat(22) } },
  })).status, 201);
  const sends = [];
  const originalSend = barnWatchPush.barnWatchPushSender.send;
  barnWatchPush.barnWatchPushSender.send = async (target) => {
    sends.push(target.endpoint);
  };
  try {
    await barnWatchEscalation.notifyCameraBackOnline(barnId, "stall-1", "Foaling stall");
    assert.equal(sends.some((endpoint) => endpoint === ownerEndpoint), false);
    assert.equal(sends.some((endpoint) => endpoint === managerEndpoint), true);
  } finally {
    barnWatchPush.barnWatchPushSender.send = originalSend;
  }
});

async function armThreePersonCalls() {
  await armCallEscalation();
  await db.query("update stable_memberships set role='manager' where stable_id=$1 and user_id=$2", [barnId, member]);
  const saved = await call(`/api/barns/${barnId}/watch-oncall`, {
    method: "PUT",
    token: ownerToken,
    body: { userIds: [owner, manager, member] },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
}

function callPhones(placed) {
  return placed.filter((row) => row.url.endsWith("/v2/calls")).map((row) => row.body.to);
}

test("three on-call people are called in order across rounds 1 through 3", async () => {
  await armThreePersonCalls();
  const placed = [];
  let callNo = 0;
  barnWatchEscalation.useBarnWatchEscalationFetch(async (url, init) => {
    placed.push({ url: String(url), body: JSON.parse(String(init.body || "{}")) });
    if (String(url).endsWith("/v2/calls")) {
      callNo += 1;
      return new Response(JSON.stringify({ data: { call_control_id: "cc-order-" + callNo } }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ data: { id: "msg-order" } }), { status: 200, headers: { "Content-Type": "application/json" } });
  });
  const created = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body: { id: "call-order-1", ts: "2027-01-01T22:00:00.000Z", camera: "stall-1", type: "down_long", severity: "critical", details: { seconds: 180 } },
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  await sleep(1200);
  await sleep(1200);
  for (let i = 1; i < 9; i += 1) {
    assert.equal(callPhones(placed).length, i);
    await barnWatchCalls.handleBarnWatchCallEvent("call.hangup", { call_control_id: "cc-order-" + i });
    await sleep(30);
  }
  assert.deepEqual(callPhones(placed), [
    "+15555550100", "+15555550101", "+15555550102",
    "+15555550100", "+15555550101", "+15555550102",
    "+15555550100", "+15555550101", "+15555550102",
  ]);
});

test("a contested call claim retries the same recipient", async () => {
  await armThreePersonCalls();
  const placed = [];
  barnWatchEscalation.useBarnWatchEscalationFetch(async (url, init) => {
    placed.push({ url: String(url), body: JSON.parse(String(init.body || "{}")) });
    if (String(url).endsWith("/v2/calls")) {
      return new Response(JSON.stringify({ data: { call_control_id: "cc-contest-" + callPhones(placed).length } }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ data: { id: "msg-contest" } }), { status: 200, headers: { "Content-Type": "application/json" } });
  });
  const created = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body: { id: "call-contest-1", ts: "2027-01-01T22:10:00.000Z", camera: "stall-1", type: "down_long", severity: "critical", details: { seconds: 180 } },
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  await sleep(1200);
  await sleep(1200);
  assert.deepEqual(callPhones(placed), ["+15555550100"]);
  await db.query(
    `insert into barn_watch_alert_claims (stable_id, event_id, channel, recipient_user_id, round, attempt, status)
     values ($1, $2, 'call', $3, 1, 1, 'sending')`,
    [barnId, created.data.eventId, manager],
  );
  await barnWatchCalls.handleBarnWatchCallEvent("call.hangup", { call_control_id: "cc-contest-1" });
  await sleep(1200);
  assert.deepEqual(callPhones(placed), ["+15555550100"]);
  await db.query(
    "update barn_watch_alert_claims set status='failed', claimed_at=now() where event_id=$1 and recipient_user_id=$2 and round=1 and attempt=1",
    [created.data.eventId, manager],
  );
  await sleep(1200);
  assert.deepEqual(callPhones(placed), ["+15555550100", "+15555550101"]);
});

test("a contested first call attempt reschedules and completes the chain", async () => {
  await armThreePersonCalls();
  const placed = [];
  barnWatchEscalation.useBarnWatchEscalationFetch(async (url, init) => {
    placed.push({ url: String(url), body: JSON.parse(String(init.body || "{}")) });
    if (String(url).endsWith("/v2/calls")) {
      return new Response(JSON.stringify({ data: { call_control_id: "cc-first-" + callPhones(placed).length } }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ data: { id: "msg-first" } }), { status: 200, headers: { "Content-Type": "application/json" } });
  });
  const created = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body: { id: "call-first-contest", ts: "2027-01-01T22:20:00.000Z", camera: "stall-1", type: "down_long", severity: "critical", details: { seconds: 180 } },
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  await db.query(
    `insert into barn_watch_alert_claims (stable_id, event_id, channel, recipient_user_id, round, attempt, status)
     values ($1, $2, 'call', $3, 1, 0, 'sending')`,
    [barnId, created.data.eventId, owner],
  );
  await sleep(1200);
  await sleep(1200);
  assert.equal(callPhones(placed).length, 0);
  await db.query(
    "update barn_watch_alert_claims set status='failed' where event_id=$1 and recipient_user_id=$2 and round=1 and attempt=0",
    [created.data.eventId, owner],
  );
  await sleep(1200);
  assert.deepEqual(callPhones(placed), ["+15555550100"]);
  await barnWatchCalls.handleBarnWatchCallEvent("call.hangup", { call_control_id: "cc-first-1" });
  await sleep(30);
  assert.deepEqual(callPhones(placed), ["+15555550100", "+15555550101"]);
});

test("an ack mid-chain stops later calls", async () => {
  await armThreePersonCalls();
  const placed = [];
  barnWatchEscalation.useBarnWatchEscalationFetch(async (url, init) => {
    placed.push({ url: String(url), body: JSON.parse(String(init.body || "{}")) });
    if (String(url).endsWith("/v2/calls")) {
      return new Response(JSON.stringify({ data: { call_control_id: "cc-mid-ack" } }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ data: { id: "msg-mid-ack" } }), { status: 200, headers: { "Content-Type": "application/json" } });
  });
  const created = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body: { id: "call-mid-ack", ts: "2027-01-01T22:30:00.000Z", camera: "stall-1", type: "down_long", severity: "critical", details: { seconds: 180 } },
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  await sleep(1200);
  await sleep(1200);
  assert.equal(callPhones(placed).length, 1);
  assert.equal((await call(`/api/barns/${barnId}/watch-events/${created.data.eventId}/ack`, {
    method: "POST",
    token: ownerToken,
    body: {},
  })).status, 200);
  await barnWatchCalls.handleBarnWatchCallEvent("call.hangup", { call_control_id: "cc-mid-ack" });
  await sleep(1200);
  assert.equal(callPhones(placed).length, 1);
});

test("two concurrent workers place one call per recipient per round", async () => {
  await armThreePersonCalls();
  const placed = [];
  barnWatchEscalation.useBarnWatchEscalationFetch(async (url, init) => {
    placed.push({ url: String(url), body: JSON.parse(String(init.body || "{}")) });
    if (String(url).endsWith("/v2/calls")) {
      await sleep(40);
      return new Response(JSON.stringify({ data: { call_control_id: "cc-two-" + callPhones(placed).length } }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ data: { id: "msg-two" } }), { status: 200, headers: { "Content-Type": "application/json" } });
  });
  const created = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body: { id: "call-two-workers", ts: "2027-01-01T22:40:00.000Z", camera: "stall-1", type: "down_long", severity: "critical", details: { seconds: 180 } },
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  await sleep(1200);
  await sleep(1200);
  assert.equal(callPhones(placed).length, 1);
  const state = barnWatchCalls.barnWatchEscalation(created.data.eventId);
  state.callControlId = null;
  state.callingUserId = null;
  await Promise.all([
    barnWatchCalls.escalate(created.data.eventId),
    barnWatchCalls.escalate(created.data.eventId),
  ]);
  assert.deepEqual(callPhones(placed), ["+15555550100", "+15555550101"]);
});

test("repeat SMS still reaches every on-call recipient", async () => {
  await armThreePersonCalls();
  process.env.BARN_WATCH_SMS_REPEAT_SECONDS = "1";
  const placed = [];
  barnWatchEscalation.useBarnWatchEscalationFetch(async (url, init) => {
    placed.push({ url: String(url), body: JSON.parse(String(init.body || "{}")) });
    if (String(url).endsWith("/v2/calls")) {
      return new Response(JSON.stringify({ data: { call_control_id: "cc-sms-repeat" } }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ data: { id: "msg-sms-repeat" } }), { status: 200, headers: { "Content-Type": "application/json" } });
  });
  const created = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-1" },
    body: { id: "sms-repeat-1", ts: "2027-01-01T22:50:00.000Z", camera: "stall-1", type: "down_long", severity: "critical", details: { seconds: 180 } },
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  await sleep(1200);
  await sleep(1200);
  const firstSms = placed.filter((row) => row.url.endsWith("/v2/messages")).length;
  assert.equal(firstSms >= 3, true);
  for (let i = 1; i <= 9; i += 1) {
    await barnWatchCalls.handleBarnWatchCallEvent("call.hangup", { call_control_id: "cc-sms-repeat" });
    await sleep(30);
  }
  await sleep(6000);
  const sms = placed.filter((row) => row.url.endsWith("/v2/messages"));
  assert.equal(sms.length >= firstSms + 3, true);
  delete process.env.BARN_WATCH_SMS_REPEAT_SECONDS;
});
