const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
process.env.BARN_WATCH_TOKEN_SECRET = "barn-watch-test-secret";
process.env.FEATURE_BARN_WATCH = "on";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const barnWatch = require("../dist/lib/barnWatch");
const barnWatchMonitor = require("../dist/lib/barnWatchMonitor");
const barnWatchMares = require("../dist/lib/barnWatchMares");
const barnWatchEscalation = require("../dist/lib/barnWatchEscalation");

const owner = "a1111111-1111-4111-8111-111111111111";

let database, db, server, origin, barnId, horseId, pregnancyId;
let ownerToken;
const tokens = [];

function camerasJson(map) {
  process.env.BARN_CAMERAS_JSON = JSON.stringify(map);
  barnWatch.resetBarnWatchState();
  barnWatchMonitor.resetBarnWatchMonitor();
  barnWatchMares.resetBarnWatchMares();
  barnWatchEscalation.resetBarnWatchEscalation();
}

async function call(path, { method = "GET", token, body, headers } = {}) {
  const response = await fetch(origin + path, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...(headers ?? {}),
    },
    body: body ? JSON.stringify(body) : undefined,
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

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id, email) values ($1, $2)", [owner, "owner-mares@example.test"]);
  await db.query("update accounts set email=$2, first_name='Owner', last_name='Watch' where id=$1", [owner, "owner-mares@example.test"]);
  barnId = (await db.query("insert into member_stables(name, owner_id) values ('Mare Barn', $1) returning id", [owner])).rows[0].id;
  await db.query(
    "insert into stable_memberships(stable_id, user_id, display_name, role) values ($1,$2,'Owner','owner')",
    [barnId, owner],
  );
  horseId = (
    await db.query(
      "insert into member_horses(stable_id, inventory, tracking, created_by) values ($1, $2::jsonb, '{}'::jsonb, $3) returning id",
      [barnId, JSON.stringify({ horseName: "Truge", sex: "mare" }), owner],
    )
  ).rows[0].id;
  await db.query(
    "insert into repro_mares(stable_id, member_horse_id, role, reproductive_status, created_by) values ($1,$2,'broodmare','in_foal',$3)",
    [barnId, horseId, owner],
  );
  pregnancyId = (
    await db.query(
      `insert into repro_pregnancies(stable_id, carrying_horse_id, stallion_name, conception_date, expected_foaling_date, foal_watch_start_date, status, created_by)
       values ($1,$2,'Rock Your World','2026-02-18','2027-01-24','2027-01-04','in_foal',$3) returning id`,
      [barnId, horseId, owner],
    )
  ).rows[0].id;
  ownerToken = auth.createSession({
    id: owner,
    username: "owner-mares@example.test",
    displayName: "Owner",
    role: "member",
    email: "owner-mares@example.test",
  });
  tokens.push(ownerToken);
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

test("foaling list mares are offered first and assignment survives a restart", async () => {
  camerasJson({
    [barnId]: [
      { id: "foalingstall1", name: "Foaling Stall 1" },
      { id: "foalingstall2", name: "Foaling Stall 2" },
    ],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-mares" });

  const picker = await call(`/api/barns/${barnId}/watch-mares/picker`, { token: ownerToken });
  assert.equal(picker.status, 200, JSON.stringify(picker.data));
  assert.equal(picker.data.mares[0].source, "foaling_list");
  assert.equal(picker.data.mares[0].mareName, "Truge");
  assert.equal(picker.data.mares[0].pregnancyId, pregnancyId);
  assert.equal(picker.data.mares[0].coverDate, "2026-02-18");
  assert.equal(picker.data.mares[0].dueDate, "2027-01-24");

  const assigned = await call(`/api/barns/${barnId}/cameras/foalingstall1/mare`, {
    method: "PUT",
    token: ownerToken,
    body: { memberHorseId: horseId, pregnancyId },
  });
  assert.equal(assigned.status, 200, JSON.stringify(assigned.data));
  assert.equal(assigned.data.mare.mareName, "Truge");
  assert.equal(assigned.data.mare.dueDate, "2027-01-24");
  assert.equal(assigned.data.mare.coverDate, "2026-02-18");
  assert.match(assigned.data.mare.summary, /Truge/);
  assert.match(assigned.data.mare.summary, /due in/);

  await call(`/api/barns/${barnId}/cameras/foalingstall2/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { mode: "watch" },
  });

  barnWatchMares.resetBarnWatchMares();
  barnWatchMonitor.resetBarnWatchMonitor();
  const again = await call(`/api/barns/${barnId}/watch-foaling`, { token: ownerToken });
  assert.equal(again.status, 200, JSON.stringify(again.data));
  const stall1 = again.data.cameras.find((camera) => camera.id === "foalingstall1");
  assert.equal(stall1.mare.mareName, "Truge");
  assert.equal(stall1.mare.pregnancyId, pregnancyId);
});

test("alert text and call script include the mare name, and watch cameras stay off the foaling list", async () => {
  camerasJson({
    [barnId]: [
      { id: "foalingstall1", name: "Foaling Stall 1" },
      { id: "foalingstall2", name: "Foaling Stall 2" },
    ],
  });
  process.env.BARN_WATCH_DEVICE_KEYS_JSON = JSON.stringify({ [barnId]: "device-secret-mares" });
  await call(`/api/barns/${barnId}/cameras/foalingstall1/mare`, {
    method: "PUT",
    token: ownerToken,
    body: { memberHorseId: horseId, pregnancyId },
  });
  await call(`/api/barns/${barnId}/cameras/foalingstall2/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { mode: "watch" },
  });

  const config = await call(`/api/barn-watch/device/config?barnId=${barnId}`, {
    headers: { "X-Barn-Watch-Device-Key": "device-secret-mares" },
  });
  assert.equal(config.status, 200, JSON.stringify(config.data));
  assert.deepEqual(
    config.data.cameras.map((camera) => camera.id),
    ["foalingstall1"],
  );
  assert.equal(config.data.cameras[0].mareName, "Truge");
  assert.equal(config.data.cameras.some((camera) => camera.id === "foalingstall2"), false);
  assert.equal(config.data.allCameras.some((camera) => camera.id === "foalingstall2"), true);

  const copy = await barnWatchMares.foalingAlertCopy(barnId, "foalingstall1", "Foaling Stall 1", "down_long", { seconds: 600 });
  assert.equal(copy, "Truge in Foaling Stall 1 has been down 10 minutes.");

  const event = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-mares" },
    body: {
      id: "evt-truge-down",
      ts: "2027-01-01T14:00:00.000Z",
      camera: "foalingstall1",
      type: "down_long",
      severity: "critical",
      details: { seconds: 600 },
    },
  });
  assert.equal(event.status, 200, JSON.stringify(event.data));
  const staged = barnWatchEscalation.stagedEscalation(event.data.eventId);
  assert.ok(staged, "foaling camera should escalate");
  assert.match(staged.message, /Truge/);
  assert.match(staged.message, /Foaling Stall 1/);
  const speak = barnWatchEscalation.stagedSpeakPayload({
    barnName: "Mare Barn",
    cameraName: "Foaling Stall 1",
    message: staged.message,
  });
  assert.match(speak, /Truge/);

  const skipped = await call("/api/barn-watch/device/events", {
    method: "POST",
    headers: { "X-Barn-Watch-Device-Key": "device-secret-mares" },
    body: {
      id: "evt-stall2-down",
      ts: "2027-01-01T14:01:00.000Z",
      camera: "foalingstall2",
      type: "down_long",
      severity: "critical",
      details: { seconds: 600 },
    },
  });
  assert.equal(skipped.status, 200, JSON.stringify(skipped.data));
  assert.equal(barnWatchEscalation.stagedEscalation(skipped.data.eventId), null);
});

test("logged signs raise HIGH ALERT and never lower sensitivity", async () => {
  camerasJson({
    [barnId]: [{ id: "foalingstall1", name: "Foaling Stall 1" }],
  });
  await call(`/api/barns/${barnId}/cameras/foalingstall1/monitoring`, {
    method: "PUT",
    token: ownerToken,
    body: { mode: "foaling", sensitivity: "low" },
  });
  await call(`/api/barns/${barnId}/cameras/foalingstall1/mare`, {
    method: "PUT",
    token: ownerToken,
    body: { memberHorseId: horseId, pregnancyId },
  });
  const before = await call(`/api/barns/${barnId}/watch-foaling`, { token: ownerToken });
  const start = before.data.mares.find((row) => row.cameraId === "foalingstall1");
  const signed = await call(`/api/barns/${barnId}/cameras/foalingstall1/foal-signs`, {
    method: "POST",
    token: ownerToken,
    body: { waxing: true, milkCalciumPpm: 220, milkPh: 6.2, tailheadRelaxation: 4, udderScore: 4 },
  });
  assert.equal(signed.status, 200, JSON.stringify(signed.data));
  assert.equal(signed.data.mare.posture, "high_alert");
  assert.equal(signed.data.mare.sensitivity, "high");
  assert.ok(signed.data.mare.threshold <= start.threshold);
});
