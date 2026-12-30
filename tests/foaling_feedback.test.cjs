// Foal race updates, recipient-mare foaling watch, and automatic Barn Office foaling charges.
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
const { notifySettled } = require("../dist/lib/notify");
const { notifyFoalRaceEvents } = require("../dist/lib/foalRaceUpdates");

const owner = "81111111-1111-4111-8111-111111111111";
const donorOwner = "82222222-2222-4222-8222-222222222222";
const tokens = {};
let database, db, server, origin, stable, donorId, recipId, pregnancyId;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, name] of [[owner, "Olive"], [donorOwner, "Dana"]]) {
    const email = name.toLowerCase() + "@foal-feedback.test";
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
    tokens[id] = auth.createSession({ id, username: email, displayName: `${name} Test`, role: "member", email });
  }
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  Object.values(tokens).forEach((t) => auth.destroySession(t));
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, { as, method, json, stable: sid } = {}) {
  const headers = as ? { Authorization: "Bearer " + tokens[as] } : {};
  if (sid) headers["X-Stayblz-Stable"] = sid;
  if (json !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(origin + path, {
    method: method ?? (json !== undefined ? "POST" : "GET"),
    headers,
    body: json !== undefined ? JSON.stringify(json) : undefined,
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

test("owners see progeny race entries for mares in My horses", async () => {
  await db.query("insert into owner_horses (owner_id, name, breed, sex) values ($1, 'Miss Matzoball', 'Quarter Horse', 'mare')", [owner]);
  const today = new Date().toISOString().slice(0, 10);
  await db.query(
    `insert into formfav_entries (code, race_date, slug, race_number, horse_key, horse_name, sire, dam, scratched, details)
     values ('gallops', $1, 'los-alamitos', 4, 'gallops|louisiana baby', 'Louisiana Baby', 'Open Me A Corona', 'Miss Matzoball', false, '{}'::jsonb)`,
    [today],
  );
  const listed = await call("/api/foal-races", { as: owner });
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  assert.equal(listed.data.races.length, 1);
  assert.equal(listed.data.races[0].horseName, "Louisiana Baby");
  assert.equal(listed.data.races[0].parentName, "Miss Matzoball");
  assert.equal(listed.data.races[0].parentRole, "dam");
  assert.equal(listed.data.races[0].relation, "foal");
  const outsider = await call("/api/foal-races", { as: donorOwner });
  assert.equal(outsider.status, 200);
  assert.equal(outsider.data.races.length, 0);
});

test("owners are notified when a horse in their inventory is entered and when it has a result", async () => {
  await db.query("insert into owner_horses (owner_id, name, breed, sex) values ($1, 'Open Me A Corona', 'Quarter Horse', 'stallion')", [donorOwner]);
  const today = new Date().toISOString().slice(0, 10);
  await db.query(
    `insert into formfav_entries (code, race_date, slug, race_number, horse_key, horse_name, sire, dam, scratched, position, details)
     values ('gallops', $1, 'los-alamitos', 6, 'gallops|open me a corona', 'Open Me A Corona', 'Corona Cartel', 'Dashs Centerfold', false, 2, '{}'::jsonb)`,
    [today],
  );
  const listed = await call("/api/foal-races", { as: donorOwner });
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  assert.ok(listed.data.races.some((row) => row.horseName === "Open Me A Corona" && row.relation === "self" && row.status === "result" && row.position === 2));
  const sent = await notifyFoalRaceEvents([
    {
      kind: "race_result",
      ref: "result-corona-1",
      horse: "Open Me A Corona",
      body: "Los Alamitos · race 6 · finished 2nd",
    },
  ]);
  await notifySettled();
  assert.ok(sent >= 1);
  const alerts = await db.query("select chat_title, body from chat_alerts where user_id=$1 and kind='foal_race'", [donorOwner]);
  assert.ok(alerts.rows.some((row) => /Open Me A Corona/.test(row.chat_title) && /your horse/.test(row.body) && /finished 2nd/.test(row.body)));
});

test("a progeny entry alerts the dam owner once", async () => {
  const sent = await notifyFoalRaceEvents([
    {
      kind: "race_entry",
      ref: "entry-louisiana-1",
      horse: "Louisiana Baby",
      dam: "Miss Matzoball",
      sire: "Open Me A Corona",
      body: "Los Alamitos · race 4",
    },
  ]);
  await notifySettled();
  assert.ok(sent >= 1);
  const alerts = await db.query("select chat_title, body, link from chat_alerts where user_id=$1 and kind='foal_race'", [owner]);
  assert.equal(alerts.rows.length, 1);
  assert.match(alerts.rows[0].chat_title, /Louisiana Baby/);
  assert.match(alerts.rows[0].body, /Miss Matzoball/);
  assert.equal(alerts.rows[0].link, "/account/horses#foal-races");
});

test("a recipient pregnancy needs the donor mare, then foaling bills Barn Office and alerts the donor owner", async () => {
  const created = await call("/api/workspaces", { as: owner, json: { name: "Recip Barn" } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  stable = created.data.stable.id;

  const donorHorse = await db.query(
    "insert into owner_horses (owner_id, name, breed, sex) values ($1, 'Metallic Cat', 'Quarter Horse', 'mare') returning id",
    [donorOwner],
  );
  const donor = await call("/api/inventory", {
    as: owner,
    stable,
    json: { breed: "Quarter Horse", horseName: "Metallic Cat", ownership: "client", clientName: "Dana Owner" },
  });
  assert.equal(donor.status, 201, JSON.stringify(donor.data));
  donorId = donor.data.item.id;
  await db.query("update member_horses set owner_horse_id=$2 where id=$1", [donorId, donorHorse.rows[0].id]);

  const recip = await call("/api/inventory", {
    as: owner,
    stable,
    json: { breed: "Quarter Horse", horseName: "Recip 12", ownership: "stable" },
  });
  assert.equal(recip.status, 201, JSON.stringify(recip.data));
  recipId = recip.data.item.id;

  assert.equal((await call("/api/workspace/reproduction/mares", { as: owner, stable, json: { memberHorseId: donorId, role: "donor" } })).status, 201);
  assert.equal((await call("/api/workspace/reproduction/mares", { as: owner, stable, json: { memberHorseId: recipId, role: "recip" } })).status, 201);

  const missingDonor = await call("/api/workspace/reproduction/pregnancies", {
    as: owner,
    stable,
    json: { carryingHorseId: recipId, conceptionDate: "2026-03-01", stallionName: "First Moonflash" },
  });
  assert.equal(missingDonor.status, 400);
  assert.match(missingDonor.data.error, /donor mare/i);

  const opened = await call("/api/workspace/reproduction/pregnancies", {
    as: owner,
    stable,
    json: { carryingHorseId: recipId, donorHorseId: donorId, conceptionDate: "2026-03-01", stallionName: "First Moonflash" },
  });
  assert.equal(opened.status, 201, JSON.stringify(opened.data));
  pregnancyId = opened.data.pregnancy.id;
  assert.equal(opened.data.pregnancy.donorHorseId, donorId);
  assert.equal(opened.data.pregnancy.carryingHorseId, recipId);

  const watch = await call(`/api/workspace/reproduction/pregnancies/${pregnancyId}/watch-logs`, {
    as: owner,
    stable,
    json: { alertLevel: "imminent", notes: "Waxed overnight" },
  });
  assert.equal(watch.status, 201, JSON.stringify(watch.data));
  await notifySettled();
  const donorAlerts = await db.query("select chat_title, body from chat_alerts where user_id=$1 and kind='reproduction'", [donorOwner]);
  assert.ok(donorAlerts.rows.some((row) => /Recip 12/.test(row.chat_title) && /Metallic Cat/.test(row.body)));

  const foaled = await call(`/api/workspace/reproduction/pregnancies/${pregnancyId}/foal`, {
    as: owner,
    stable,
    json: { foaledAt: "2026-04-10T06:00:00.000Z", foalSex: "filly" },
  });
  assert.equal(foaled.status, 201, JSON.stringify(foaled.data));
  assert.ok(foaled.data.foaling.billingChargeId);
  assert.equal(foaled.data.barnOfficeChargeCreated, true);
  const charge = await db.query("select horse_id, description, amount_cents, status from billing_charges where id=$1", [foaled.data.foaling.billingChargeId]);
  assert.equal(charge.rows[0].horse_id, donorId);
  assert.match(charge.rows[0].description, /Recip 12/);
  assert.equal(Number(charge.rows[0].amount_cents), 50000);
  assert.equal(charge.rows[0].status, "unbilled");

  const again = await call(`/api/workspace/reproduction/pregnancies/${pregnancyId}/foal`, {
    as: owner,
    stable,
    json: { foaledAt: "2026-04-10T06:00:00.000Z", foalSex: "filly" },
  });
  assert.equal(again.status, 201, JSON.stringify(again.data));
  const charges = await db.query("select count(*)::int as n from billing_charges where stable_id=$1 and description like 'Foaling attendance%'", [stable]);
  assert.equal(charges.rows[0].n, 1);
});
