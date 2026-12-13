// Account deletion, reports, blocks, native push, and a Bearer token for the apps.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FEATURE_ACCOUNT_DELETION = "on";
process.env.FEATURE_REPORTS = "on";
process.env.FEATURE_NATIVE_PUSH = "on";

const { installDatabase } = require("./support/pgrest.cjs");
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { pushNativeAlerts, useNativeTransport, resetNativePush } = require("../dist/lib/nativePush");

const member = "11111111-1111-4111-8111-111111111111";
const other = "22222222-2222-4222-8222-222222222222";
const boss = "33333333-3333-4333-8333-333333333333";
let database, server, origin, token, bossToken;

function bearer(value) {
  return { Authorization: `Bearer ${value}`, "Content-Type": "application/json" };
}

before(async () => {
  database = await installDatabase(supabase);
  const db = database.db;
  await db.query("insert into auth.users(id, email) values ($1,$2),($3,$4),($5,$6)", [
    member, "member@example.test", other, "other@example.test", boss, "boss@example.test",
  ]);
  await db.query("update accounts set first_name='Mina', last_name='Member', email='member@example.test', status='active' where id=$1", [member]);
  await db.query("update accounts set first_name='Omar', last_name='Other', email='other@example.test', status='active' where id=$1", [other]);
  await db.query("update accounts set first_name='Bea', last_name='Boss', email='boss@example.test', platform_role='superadmin', status='active' where id=$1", [boss]);
  const conversation = (await db.query(
    `insert into personal_conversations (title, created_by, member_ids, member_names)
     values ('Chat', $1, array[$1::uuid], jsonb_build_object($1::text, 'Mina Member')) returning id`,
    [member],
  )).rows[0].id;
  await db.query(
    `insert into personal_messages (conversation_id, sender_id, sender, body, client_id)
     values ($1, $2, 'Mina Member', 'hello from me', '44444444-4444-4444-8444-444444444444')`,
    [conversation, member],
  );
  await db.query(
    `insert into marketplace_listings (seller_id, seller_name, name, price, breed, discipline, horse_type, gender, color, age, height_in, location)
     values ($1, 'Omar Other', 'Bay mare', 1000, 'Thoroughbred', 'Racing', 'Broodmare', 'Mare', 'Bay', 5, 64, 'Ocala, FL')`,
    [other],
  );
  token = auth.createSession({ id: member, username: "member@example.test", displayName: "Mina Member", role: "member", email: "member@example.test" });
  bossToken = auth.createSession({ id: boss, username: "boss@example.test", displayName: "Bea Boss", role: "superadmin", email: "boss@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  resetNativePush();
  if (server) await new Promise((resolve) => server.close(resolve));
  if (database) await database.close();
});

test("a native login token is a Bearer session", async () => {
  const login = await fetch(origin + "/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "superadmin", password: "unit-test-only-password", client: "native" }),
  });
  const body = await login.json();
  assert.equal(typeof body.token, "string");
  const me = await fetch(origin + "/api/auth/me", { headers: { Authorization: `Bearer ${body.token}` } });
  assert.equal(me.status, 200);
  assert.equal((await me.json()).user.role, "superadmin");
});

test("closing an account anonymizes the person and keeps the horse history", async () => {
  const horse = await database.db.query(
    `insert into owner_horses (owner_id, name, breed, sex, sire, dam, status) values ($1, 'Kept', 'Thoroughbred', 'filly', 'Sire', 'Dam', 'racing') returning id`,
    [member],
  );
  const otherHorse = await database.db.query(
    `insert into owner_horses (owner_id, name, breed, sex, sire, dam, status) values ($1, 'Theirs', 'Thoroughbred', 'colt', 'Sire', 'Dam', 'racing') returning id`,
    [other],
  );
  const refused = await fetch(origin + "/api/me", {
    method: "DELETE",
    headers: bearer(token),
    body: JSON.stringify({ confirm: "no" }),
  });
  assert.equal(refused.status, 400);
  const closed = await fetch(origin + "/api/me", {
    method: "DELETE",
    headers: bearer(token),
    body: JSON.stringify({ confirm: "DELETE" }),
  });
  assert.equal(closed.status, 200, await closed.text());
  const account = await database.db.query("select first_name, last_name, email, status from accounts where id=$1", [member]);
  assert.equal(account.rows[0].first_name, "Deleted");
  assert.equal(account.rows[0].email, "");
  assert.equal(account.rows[0].status, "closed");
  const message = await database.db.query("select sender, body from personal_messages where sender_id=$1", [member]);
  assert.equal(message.rows[0].sender, "Deleted user");
  assert.equal(message.rows[0].body, "Deleted user");
  const kept = await database.db.query("select name from owner_horses where id=$1", [horse.rows[0].id]);
  const theirs = await database.db.query("select name, owner_id from owner_horses where id=$1", [otherHorse.rows[0].id]);
  assert.equal(kept.rows[0].name, "Kept");
  assert.equal(theirs.rows[0].owner_id, other);
});

test("a report can be filed and resolved, and a block hides that seller", async () => {
  const filed = await fetch(origin + "/api/reports", {
    method: "POST",
    headers: bearer(bossToken),
    body: JSON.stringify({ targetType: "listing", targetId: "55555555-5555-4555-8555-555555555555", reason: "scam", note: "looks wrong" }),
  });
  const report = await filed.json();
  assert.equal(filed.status, 201, JSON.stringify(report));
  const list = await fetch(origin + "/api/admin/reports", { headers: bearer(bossToken) });
  const open = await list.json();
  assert.equal(open.reports.some((row) => row.id === report.id && row.reason === "scam"), true);
  const resolved = await fetch(origin + "/api/admin/reports/" + report.id + "/resolve", { method: "POST", headers: bearer(bossToken) });
  assert.equal(resolved.status, 200);
  const blocked = await fetch(origin + "/api/users/" + other + "/block", { method: "POST", headers: bearer(bossToken) });
  assert.equal(blocked.status, 200);
  const listings = await fetch(origin + "/api/marketplace/listings", { headers: bearer(bossToken) });
  const shown = await listings.json();
  assert.equal(shown.listings.some((row) => row.sellerId === other || row.seller_id === other), false);
  const unblocked = await fetch(origin + "/api/users/" + other + "/block", { method: "DELETE", headers: bearer(bossToken) });
  assert.equal(unblocked.status, 200);
});

test("a dead native token is removed and a missing provider is skipped", async () => {
  const saved = await fetch(origin + "/api/push/native-token", {
    method: "POST",
    headers: bearer(bossToken),
    body: JSON.stringify({ token: "device-token-ios-0001", platform: "ios" }),
  });
  assert.equal(saved.status, 200);
  useNativeTransport({
    ios: async () => "dead",
    android: async () => "skip",
  });
  await pushNativeAlerts([{ userId: boss, title: "Stayblz", body: "Hello", url: "/dashboard" }]);
  const left = await database.db.query("select count(*)::int as n from native_push_tokens where user_id=$1", [boss]);
  assert.equal(left.rows[0].n, 0);
  process.env.FEATURE_NATIVE_PUSH = "off";
  const hidden = await fetch(origin + "/api/push/native-token", {
    method: "POST",
    headers: bearer(bossToken),
    body: JSON.stringify({ token: "device-token-ios-0002", platform: "ios" }),
  });
  assert.equal(hidden.status, 404);
  process.env.FEATURE_NATIVE_PUSH = "on";
});
