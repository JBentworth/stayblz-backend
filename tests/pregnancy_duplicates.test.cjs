// Duplicate active pregnancies must not 503 mare detail, and create/delete/restore stay safe.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
process.env.FEATURE_PREGNANCY_DELETE = "on";
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { pregnancyDeleteOn, featureFlags } = require("../dist/lib/features");
const { pickKeeper, groupDuplicates } = require("../scripts/cleanup-duplicate-pregnancies.cjs");

const owner = "71111111-1111-4111-8111-111111111111";
const member = "72222222-2222-4222-8222-222222222222";
const clientOwner = "73333333-3333-4333-8333-333333333333";
const coowner = "74444444-4444-4444-8444-444444444444";
const tokens = {};
let database, db, server, origin, stable, horseId, ownerHorseId, pregnancyId;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, name] of [
    [owner, "Olive"],
    [member, "Milo"],
    [clientOwner, "Casey"],
    [coowner, "Cody"],
  ]) {
    const email = name.toLowerCase() + "@example.test";
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
    tokens[id] = auth.createSession({ id, username: email, displayName: `${name} Test`, role: "member", email });
  }
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  Object.values(tokens).forEach((token) => auth.destroySession(token));
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, { as, method, json, stable: sid, headers } = {}) {
  const reqHeaders = as ? { Authorization: "Bearer " + tokens[as] } : {};
  if (sid) reqHeaders["X-Stayblz-Stable"] = sid;
  if (json !== undefined) reqHeaders["Content-Type"] = "application/json";
  Object.assign(reqHeaders, headers ?? {});
  const res = await fetch(origin + path, {
    method: method ?? (json !== undefined ? "POST" : "GET"),
    headers: reqHeaders,
    body: json !== undefined ? JSON.stringify(json) : undefined,
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

test("duplicate active pregnancies do not make mare detail unavailable", async () => {
  assert.equal(featureFlags().pregnancyDelete, true);
  assert.equal(pregnancyDeleteOn(), true);
  const created = await call("/api/workspaces", { as: owner, json: { name: "Kait Barn" } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  stable = created.data.stable.id;
  await db.query("insert into stable_memberships(stable_id,user_id,display_name,role) values($1,$2,'Milo Test','member')", [stable, member]);
  await db.query("insert into stable_memberships(stable_id,user_id,display_name,role) values($1,$2,'Casey Test','member')", [stable, clientOwner]);
  await db.query("insert into stable_memberships(stable_id,user_id,display_name,role) values($1,$2,'Cody Test','member')", [stable, coowner]);

  const ownerHorse = await db.query(
    "insert into owner_horses(owner_id,name,breed,status) values($1,'Bakers Kait','Quarter Horse','breeding') returning id",
    [clientOwner],
  );
  ownerHorseId = ownerHorse.rows[0].id;
  await db.query("insert into owner_horse_members(horse_id,account_id,status) values($1,$2,'accepted')", [ownerHorseId, coowner]);

  const horse = await call("/api/inventory", {
    as: owner,
    stable,
    json: {
      breed: "Quarter Horse",
      horseName: "Bakers Kait",
      ownership: "client",
      clientName: "Casey",
      clientUserId: clientOwner,
    },
  });
  assert.equal(horse.status, 201, JSON.stringify(horse.data));
  horseId = horse.data.item.id;
  await db.query("update member_horses set owner_horse_id=$1 where id=$2", [ownerHorseId, horseId]);

  const mare = await call("/api/workspace/reproduction/mares", {
    as: member,
    stable,
    json: { memberHorseId: horseId, role: "broodmare", reproductiveStatus: "in_foal" },
  });
  assert.equal(mare.status, 201, JSON.stringify(mare.data));

  const first = await call("/api/workspace/reproduction/pregnancies", {
    as: member,
    stable,
    json: { carryingHorseId: horseId, conceptionDate: "2026-02-24", stallionName: "Mo town" },
  });
  assert.equal(first.status, 201, JSON.stringify(first.data));
  pregnancyId = first.data.pregnancy.id;

  await db.query(
    `insert into repro_pregnancies(stable_id,carrying_horse_id,stallion_name,conception_date,expected_foaling_date,foal_watch_start_date,status,notes,created_by)
     values($1,$2,'  Mo   town  ','2026-02-24','2027-01-30','2027-01-10','in_foal','kept notes',$3)`,
    [stable, horseId, member],
  );

  const detail = await call(`/api/workspace/reproduction/mares/${horseId}`, { as: member, stable });
  assert.equal(detail.status, 200, JSON.stringify(detail.data));
  assert.equal(detail.data.pregnancy.stallionName.trim().replace(/\s+/g, " "), "Mo town");
  assert.equal(detail.data.pregnancy.notes, "kept notes");

  const listed = await call("/api/workspace/reproduction/pregnancies", { as: member, stable });
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  assert.equal(listed.data.pregnancies.length, 2);

  const overview = await call("/api/workspace/reproduction/overview", { as: owner, stable });
  assert.equal(overview.status, 200, JSON.stringify(overview.data));
  assert.equal(overview.data.inFoalCount, 2);
});

test("creating the same active pregnancy returns 409, and an Idempotency-Key retry is harmless", async () => {
  const again = await call("/api/workspace/reproduction/pregnancies", {
    as: member,
    stable,
    json: { carryingHorseId: horseId, conceptionDate: "2026-02-24", stallionName: "mo town" },
  });
  assert.equal(again.status, 409, JSON.stringify(again.data));
  assert.equal(again.data.code, "pregnancy_exists");
  assert.ok(again.data.existingId);
  assert.equal(again.data.pregnancy.id, again.data.existingId);

  const keyed = await call("/api/workspace/reproduction/pregnancies", {
    as: member,
    stable,
    json: { carryingHorseId: horseId, conceptionDate: "2026-03-01", stallionName: "Other Sire" },
    headers: { "Idempotency-Key": "preg-retry-1" },
  });
  assert.equal(keyed.status, 201, JSON.stringify(keyed.data));
  const replay = await call("/api/workspace/reproduction/pregnancies", {
    as: member,
    stable,
    json: { carryingHorseId: horseId, conceptionDate: "2026-03-01", stallionName: "Other Sire" },
    headers: { "Idempotency-Key": "preg-retry-1" },
  });
  assert.equal(replay.status, 200, JSON.stringify(replay.data));
  assert.equal(replay.data.deduplicated, true);
  assert.equal(replay.data.pregnancy.id, keyed.data.pregnancy.id);

  const count = await db.query("select count(*)::int as n from repro_pregnancies where carrying_horse_id=$1 and deleted_at is null", [horseId]);
  assert.equal(count.rows[0].n, 3);
});

test("only the mare owner, a co-owner, or a barn admin can delete, and deleted rows leave lists", async () => {
  const denied = await call(`/api/workspace/reproduction/pregnancies/${pregnancyId}`, {
    as: member,
    stable,
    method: "DELETE",
  });
  assert.equal(denied.status, 403, JSON.stringify(denied.data));

  const deleted = await call(`/api/workspace/reproduction/pregnancies/${pregnancyId}`, {
    as: clientOwner,
    stable,
    method: "DELETE",
  });
  assert.equal(deleted.status, 200, JSON.stringify(deleted.data));
  assert.equal(deleted.data.deleted, true);

  const listed = await call("/api/workspace/reproduction/pregnancies", { as: owner, stable });
  assert.equal(listed.data.pregnancies.some((row) => row.id === pregnancyId), false);
  const overview = await call("/api/workspace/reproduction/overview", { as: owner, stable });
  assert.equal(overview.data.inFoalCount, 2);
  const detail = await call(`/api/workspace/reproduction/mares/${horseId}`, { as: owner, stable });
  assert.equal(detail.status, 200, JSON.stringify(detail.data));
  assert.notEqual(detail.data.pregnancy.id, pregnancyId);
  assert.equal((await call(`/api/workspace/reproduction/pregnancies/${pregnancyId}`, { as: owner, stable })).status, 404);

  const reminders = await db.query("select count(*)::int as n from repro_reminders where pregnancy_id=$1", [pregnancyId]);
  assert.ok(reminders.rows[0].n >= 1);
  const listedReminders = await call("/api/workspace/reproduction/reminders", { as: owner, stable });
  assert.equal(listedReminders.status, 200);
  assert.equal(
    listedReminders.data.reminders.some((row) => row.pregnancyId === pregnancyId),
    false,
  );
});

test("restore brings a soft-deleted pregnancy back", async () => {
  const remaining = await call("/api/workspace/reproduction/pregnancies", { as: owner, stable });
  const duplicate = remaining.data.pregnancies.find((row) => row.notes === "kept notes");
  assert.ok(duplicate);
  const cleared = await call(`/api/workspace/reproduction/pregnancies/${duplicate.id}`, {
    as: owner,
    stable,
    method: "DELETE",
  });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.data));
  const restored = await call(`/api/workspace/reproduction/pregnancies/${pregnancyId}/restore`, {
    as: coowner,
    stable,
    method: "POST",
    json: {},
  });
  assert.equal(restored.status, 200, JSON.stringify(restored.data));
  assert.equal(restored.data.restored, true);
  assert.equal(restored.data.pregnancy.id, pregnancyId);
  const detail = await call(`/api/workspace/reproduction/pregnancies/${pregnancyId}`, { as: owner, stable });
  assert.equal(detail.status, 200, JSON.stringify(detail.data));
  const listed = await call("/api/workspace/reproduction/pregnancies", { as: owner, stable });
  assert.equal(listed.data.pregnancies.some((row) => row.id === pregnancyId), true);
});

test("delete stays hidden unless FEATURE_PREGNANCY_DELETE is exactly on", async () => {
  process.env.FEATURE_PREGNANCY_DELETE = "ON";
  assert.equal(pregnancyDeleteOn(), false);
  const hidden = await call(`/api/workspace/reproduction/pregnancies/${pregnancyId}`, {
    as: owner,
    stable,
    method: "DELETE",
  });
  assert.equal(hidden.status, 404);
  process.env.FEATURE_PREGNANCY_DELETE = "on";
});

test("cleanup keeps the row with more history, then the older created_at", () => {
  const groups = groupDuplicates([
    { id: "a", carrying_horse_id: "m", stallion_name: "Mo town", conception_date: "2026-02-24", notes_len: 0, watch_logs: 0, checks: 0, foalings: 0, created_at: "2026-12-30T00:36:54Z", updated_at: "2026-12-30T00:36:54Z" },
    { id: "b", carrying_horse_id: "m", stallion_name: "  mo   town ", conception_date: "2026-02-24", notes_len: 0, watch_logs: 0, checks: 0, foalings: 0, created_at: "2026-12-30T00:37:05Z", updated_at: "2026-12-30T00:37:05Z" },
    { id: "c", carrying_horse_id: "m", stallion_name: "Other", conception_date: "2026-02-24", notes_len: 9, watch_logs: 0, checks: 0, foalings: 0, created_at: "2026-12-30T00:38:00Z", updated_at: "2026-12-30T00:38:00Z" },
  ]);
  assert.equal(groups.length, 1);
  assert.equal(pickKeeper(groups[0]).id, "a");
});
