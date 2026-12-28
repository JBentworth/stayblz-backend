const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
delete process.env.FEATURE_BARN_ASSISTANT;

const bills = require("../dist/lib/barnPassThrough");
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");

const ann = "a1111111-1111-4111-8111-111111111111";
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64");
let database, db, server, origin, token, stableA, horseId;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id, email) values ($1, $2)", [ann, "ann@example.test"]);
  stableA = (await db.query("insert into member_stables(name, owner_id) values ('Barn A', $1) returning id", [ann])).rows[0].id;
  await db.query("insert into stable_memberships(stable_id, user_id, display_name, role) values ($1, $2, 'Ann Archer', 'owner')", [stableA, ann]);
  horseId = (await db.query("insert into member_horses(stable_id, inventory, tracking, created_by) values ($1, $2, '{}', $3) returning id", [stableA, { horseName: "Golden Gate" }, ann])).rows[0].id;
  token = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  auth.destroySession(token);
  delete process.env.FEATURE_BARN_ASSISTANT;
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, { method = "GET", body } = {}) {
  const response = await fetch(origin + path, {
    method,
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", "X-Stayblz-Stable": stableA },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const type = response.headers.get("content-type") || "";
  const data = type.includes("json") ? await response.json().catch(() => null) : Buffer.from(await response.arrayBuffer());
  return { status: response.status, data };
}

test("a vet bill line is read and markup is optional", () => {
  const lines = bills.parseBillText("Golden Gate exam $120.00", [{ id: "h", name: "Golden Gate" }]);
  assert.equal(lines[0].horseName, "Golden Gate");
  assert.equal(lines[0].costCents, 12000);
  assert.equal(bills.withMarkup(12000, 0), 12000);
  assert.equal(bills.withMarkup(12000, 1000), 13200);
});

test("pass-through stays hidden until the flag is on, then keeps the receipt", async () => {
  assert.equal((await call("/api/workspace/billing/pass-through/read", { method: "POST", body: { text: "Golden Gate exam $120" } })).status, 404);
  process.env.FEATURE_BARN_ASSISTANT = "on";
  const read = await call("/api/workspace/billing/pass-through/read", { method: "POST", body: { text: "Vet bill\nGolden Gate exam $120.00" } });
  assert.equal(read.status, 200, JSON.stringify(read.data));
  assert.equal(read.data.lines[0].horseName, "Golden Gate");
  const blocked = await call("/api/workspace/billing/pass-through", { method: "POST", body: { horseId, horseName: "Golden Gate", costCents: 12000, description: "Exam" } });
  assert.equal(blocked.status, 400);
  const saved = await call("/api/workspace/billing/pass-through", {
    method: "POST",
    body: { confirm: true, horseId, horseName: "Golden Gate", category: "vet", description: "Exam", costCents: 12000, markupBps: 0, fileName: "vet.jpg", contentType: "image/jpeg", receiptBase64: jpeg },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  const receipt = await call(`/api/workspace/billing/pass-through/${saved.data.chargeId}/receipt`);
  assert.equal(receipt.status, 200);
  assert.equal(receipt.data[0], 0xff);
});
