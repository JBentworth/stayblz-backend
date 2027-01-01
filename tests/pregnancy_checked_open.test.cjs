// Checked-open closes an active pregnancy and keeps the row in history.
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

const owner = "71111111-1111-4111-8111-111111111111";
const tokens = {};
let database, db, server, origin, stable, horseId, pregnancyId;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id,email) values($1,$2)", [owner, "olive-open@example.test"]);
  tokens[owner] = auth.createSession({ id: owner, username: "olive-open@example.test", displayName: "Olive Open", role: "member", email: "olive-open@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  delete process.env.FEATURE_PREGNANCY_CHECKED_OPEN;
  Object.values(tokens).forEach((token) => auth.destroySession(token));
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, { method, json, stable: sid } = {}) {
  const headers = { Authorization: "Bearer " + tokens[owner] };
  if (sid) headers["X-Stayblz-Stable"] = sid;
  if (json) headers["Content-Type"] = "application/json";
  const response = await fetch(origin + path, { method: method || (json ? "POST" : "GET"), headers, body: json ? JSON.stringify(json) : undefined });
  const data = await response.json().catch(() => ({}));
  return { status: response.status, data };
}

test("an open check leaves the pregnancy in foal while the flag is off", async () => {
  delete process.env.FEATURE_PREGNANCY_CHECKED_OPEN;
  const createdStable = await call("/api/workspaces", { json: { name: "Open Barn", kind: "breeding" } });
  assert.equal(createdStable.status, 201, JSON.stringify(createdStable.data));
  stable = createdStable.data.stable?.id || createdStable.data.id;
  const horse = await call("/api/inventory", { stable, json: { breed: "Thoroughbred", horseName: "Open Mae", ownership: "stable" } });
  assert.equal(horse.status, 201, JSON.stringify(horse.data));
  horseId = horse.data.item.id;
  const enrolled = await call("/api/workspace/reproduction/mares", { stable, json: { memberHorseId: horseId, role: "broodmare" } });
  assert.equal(enrolled.status, 201, JSON.stringify(enrolled.data));
  const pregnancy = await call("/api/workspace/reproduction/pregnancies", {
    stable,
    json: { carryingHorseId: horseId, stallionName: "Panther Island", conceptionDate: "2026-05-07" },
  });
  assert.equal(pregnancy.status, 201, JSON.stringify(pregnancy.data));
  pregnancyId = pregnancy.data.pregnancy.id;
  const check = await call("/api/workspace/reproduction/checks", {
    stable,
    json: { memberHorseId: horseId, checkType: "pregnancy_check", pregnancyStatus: "open", checkedAt: "2026-12-30T18:00:00.000Z" },
  });
  assert.equal(check.status, 201, JSON.stringify(check.data));
  const detail = await call(`/api/workspace/reproduction/mares/${horseId}`, { stable });
  assert.equal(detail.status, 200, JSON.stringify(detail.data));
  assert.equal(detail.data.pregnancy.id, pregnancyId);
  assert.equal(detail.data.pregnancy.status, "in_foal");
  assert.equal(detail.data.mare.reproductiveStatus, "in_foal");
});

test("an open check closes the pregnancy and keeps it in history when the flag is on", async () => {
  process.env.FEATURE_PREGNANCY_CHECKED_OPEN = "on";
  const check = await call("/api/workspace/reproduction/checks", {
    stable,
    json: {
      memberHorseId: horseId,
      checkType: "pregnancy_check",
      pregnancyStatus: "open",
      checkedAt: "2026-12-30T18:00:00.000Z",
      notes: "Checked open",
      providerName: "Barn vet",
    },
  });
  assert.equal(check.status, 201, JSON.stringify(check.data));
  const detail = await call(`/api/workspace/reproduction/mares/${horseId}`, { stable });
  assert.equal(detail.status, 200, JSON.stringify(detail.data));
  assert.equal(detail.data.pregnancy, null);
  assert.equal(detail.data.mare.reproductiveStatus, "open");
  assert.equal(detail.data.pregnancyHistory[0].id, pregnancyId);
  assert.equal(detail.data.pregnancyHistory[0].status, "open");
  assert.equal(detail.data.pregnancyHistory[0].stallionName, "Panther Island");
  const listed = await call("/api/workspace/reproduction/pregnancies?status=open", { stable });
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  assert.equal(listed.data.pregnancies.some((row) => row.id === pregnancyId && row.status === "open"), true);
  const kept = await call(`/api/workspace/reproduction/pregnancies/${pregnancyId}`, { stable });
  assert.equal(kept.status, 200, JSON.stringify(kept.data));
  assert.equal(kept.data.pregnancy.status, "open");
});
