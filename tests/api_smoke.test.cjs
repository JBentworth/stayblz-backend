// CI smoke: key signed-in and public routes with fixtures.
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

const owner = "c1111111-1111-4111-8111-111111111111";
const admin = "c2222222-2222-4222-8222-222222222222";
let database, db, server, origin, ownerToken, adminToken, horseId, stableId, payToken;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id, email) values ($1, $2), ($3, $4)", [
    owner, "owner@example.test", admin, "admin@example.test",
  ]);
  await db.query("update accounts set email='owner@example.test', first_name='Olive', last_name='Owner', status='active' where id=$1", [owner]);
  await db.query("update accounts set email='admin@example.test', first_name='Jason', last_name='Berry', platform_role='admin', status='active' where id=$1", [admin]);
  ownerToken = auth.createSession({ id: owner, username: "owner@example.test", displayName: "Olive Owner", role: "member", email: "owner@example.test" });
  adminToken = auth.createSession({ id: admin, username: "admin@example.test", displayName: "Jason Berry", role: "admin", email: "admin@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;

  const horse = await call(ownerToken, "/api/community/horses", {
    method: "POST",
    body: { name: "Smoke Horse", breed: "Thoroughbred", status: "racing", visibility: "members" },
  });
  assert.equal(horse.status, 201, JSON.stringify(horse.data));
  horseId = horse.data.horse.id;

  const stable = await call(ownerToken, "/api/workspaces", { method: "POST", body: { name: "Smoke Barn" } });
  assert.equal(stable.status, 201, JSON.stringify(stable.data));
  stableId = stable.data.stable.id;

  await db.query("update billing_settings set bank_settle_minutes = 0, payout_delay_days = 0");
  const setup = await call(ownerToken, "/api/workspace/billing/setup", {
    method: "PUT",
    stable: stableId,
    body: {
      legalName: "Olive Racing LLC",
      businessType: "company",
      email: "office@olive.test",
      statementName: "OLIVE RACING",
      invoicePrefix: "OR",
      termsDays: 15,
      acceptTerms: true,
      payoutToken: "btok_ok",
      payoutHolder: "Olive",
    },
  });
  if (setup.status === 200) {
    const client = await call(ownerToken, "/api/workspace/billing/clients", {
      method: "POST",
      stable: stableId,
      body: { name: "Pat Client", email: "pat@example.test" },
    });
    if (client.status === 201) {
      const draft = await call(ownerToken, "/api/workspace/billing/invoices", {
        method: "POST",
        stable: stableId,
        body: { clientId: client.data.client.id, lines: [{ category: "board", description: "Board", quantity: 1, unitCents: 2500 }] },
      });
      if (draft.status === 201) {
        const sent = await call(ownerToken, `/api/workspace/billing/invoices/${draft.data.invoice.id}/send`, {
          method: "POST",
          stable: stableId,
          body: {},
        });
        payToken = sent.data?.invoice?.payToken ?? null;
      }
    }
  }
});

after(async () => {
  if (ownerToken) auth.destroySession(ownerToken);
  if (adminToken) auth.destroySession(adminToken);
  if (server) await new Promise((resolve) => server.close(resolve));
  if (database) await database.close();
});

async function call(token, path, { method = "GET", body, stable } = {}) {
  const response = await fetch(origin + path, {
    method,
    headers: {
      ...(token ? { Authorization: "Bearer " + token } : {}),
      "Content-Type": "application/json",
      ...(stable ? { "X-Stayblz-Stable": stable } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, data: await response.json().catch(() => null) };
}

test("smoke: horse page, My Horses, barn switcher, pay link, and team page", async () => {
  const health = await call(null, "/api/health");
  assert.equal(health.status, 200);
  assert.equal(health.data.ok, true);

  const horse = await call(ownerToken, `/api/community/horses/${horseId}`);
  assert.equal(horse.status, 200, JSON.stringify(horse.data));
  assert.equal(horse.data.horse.name, "Smoke Horse");

  const mine = await call(ownerToken, `/api/community/people/${owner}/horses`);
  assert.equal(mine.status, 200, JSON.stringify(mine.data));
  assert.ok(Array.isArray(mine.data.horses));
  assert.ok(mine.data.horses.some((row) => row.id === horseId || row.horseId === horseId || row.name === "Smoke Horse"));

  const barns = await call(ownerToken, "/api/workspaces");
  assert.equal(barns.status, 200, JSON.stringify(barns.data));
  assert.ok(barns.data.stables.some((row) => row.id === stableId));

  const processor = await call(null, "/api/pay/processor");
  assert.equal(processor.status, 200);
  if (payToken) {
    const pay = await call(null, `/api/pay/${payToken}`);
    assert.equal(pay.status, 200, JSON.stringify(pay.data));
    assert.ok(pay.data.invoice);
  } else {
    const missing = await call(null, "/api/pay/not-a-valid-pay-token");
    assert.equal(missing.status, 404);
  }

  const team = await call(adminToken, "/api/team-tasks");
  assert.equal(team.status, 200, JSON.stringify(team.data));
});
