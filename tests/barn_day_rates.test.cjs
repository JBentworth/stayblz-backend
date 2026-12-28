const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
delete process.env.FEATURE_BARN_ASSISTANT;

const rates = require("../dist/lib/barnDayRates");
const plan = require("../dist/lib/barnAssistantPlan");
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");

const ann = "a1111111-1111-4111-8111-111111111111";
let database, db, server, origin, token, stableA, horseId;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id, email) values ($1, $2)", [ann, "ann@example.test"]);
  await db.query("update accounts set email='ann@example.test', first_name='Ann', last_name='Archer' where id=$1", [ann]);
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
  return { status: response.status, data: await response.json().catch(() => null) };
}

test("Anna reads a day-rate question and a laid-up status", () => {
  assert.equal(plan.planAssistantTurn("Explain the day rate").kind, "day_rate");
  assert.equal(plan.planAssistantTurn("Golden Gate is laid up").kind, "day_rate");
  assert.equal(rates.statusFromWords("Golden Gate is laid up"), "laid_up");
});

test("day rates stay hidden until the flag is on, then skip shipped-out days", async () => {
  assert.equal((await call("/api/workspace/billing/day-rates")).status, 404);
  process.env.FEATURE_BARN_ASSISTANT = "on";
  const blocked = await call("/api/workspace/billing/day-rates", { method: "POST", body: { dayRateCents: 9500 } });
  assert.equal(blocked.status, 400);
  const saved = await call("/api/workspace/billing/day-rates", { method: "POST", body: { confirm: true, dayRateCents: 9500, layupRateCents: 4000 } });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  const status = await call("/api/workspace/billing/day-rates/status", {
    method: "POST",
    body: { confirm: true, horseId, status: "shipped_out", startedOn: "2026-12-01" },
  });
  assert.equal(status.status, 200, JSON.stringify(status.data));
  const preview = await call("/api/workspace/billing/day-rates/preview", { method: "POST", body: { from: "2026-12-01", through: "2026-12-03" } });
  assert.equal(preview.status, 200, JSON.stringify(preview.data));
  assert.equal(preview.data.lines.length, 0);
  await call("/api/workspace/billing/day-rates/status", {
    method: "POST",
    body: { confirm: true, horseId, status: "returned", startedOn: "2026-12-03" },
  });
  const again = await call("/api/workspace/billing/day-rates/preview", { method: "POST", body: { from: "2026-12-01", through: "2026-12-03" } });
  assert.equal(again.data.lines[0].days, 1);
  assert.equal(again.data.lines[0].amountCents, 9500);
});
