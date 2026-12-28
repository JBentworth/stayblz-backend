const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "false";
const { app } = require("../dist/app");
const { supabase } = require("../dist/lib/supabase");
const { identity } = require("../dist/lib/identity");
const {
  accountMatchesQuery,
  canManageAccount,
  escapeLike,
} = require("../dist/lib/adminAccounts");
const { installDatabase } = require("./support/pgrest.cjs");

const customer = "11111111-1111-4111-8111-111111111111",
  admin = "22222222-2222-4222-8222-222222222222",
  otherAdmin = "77777777-7777-4777-8777-777777777777",
  superadmin = "33333333-3333-4333-8333-333333333333",
  hipCheck = "88888888-8888-4888-8888-888888888888",
  owned = "99999999-9999-4999-8999-999999999999";
const providerUsers = new Map();
let database, db, server, origin;
const originals = {};
const deletedUsers = [];

const token = (id) =>
  "h." + Buffer.from(JSON.stringify({ sub: id, aal: "aal1" })).toString("base64url") + ".s";
const subject = (value) =>
  JSON.parse(Buffer.from(value.split(".")[1], "base64url").toString()).sub;

async function call(id, path, { body, method } = {}) {
  const response = await fetch(origin + path, {
    method: method ?? (body ? "POST" : "GET"),
    headers: {
      "Content-Type": "application/json",
      Cookie: "stayblz_access=" + token(id),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, data: await response.json() };
}

async function addPerson(id, email, meta, role) {
  await db.query("insert into auth.users(id,email,raw_user_meta_data) values($1,$2,$3)", [
    id,
    email,
    JSON.stringify(meta),
  ]);
  providerUsers.set(id, {
    id,
    email,
    email_confirmed_at: "2026-11-01T00:00:00Z",
    app_metadata: {},
    user_metadata: meta,
    factors: [],
  });
  if (role) await db.query("select public.set_platform_role($1,$2)", [email, role]);
}

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await addPerson(customer, "customer@example.test", { first_name: "Casey", last_name: "Buyer" });
  await addPerson(admin, "admin@example.test", { first_name: "Ada", last_name: "Admin" }, "admin");
  await addPerson(otherAdmin, "other-admin@example.test", { first_name: "Omar", last_name: "Admin" }, "admin");
  await addPerson(superadmin, "owner@example.test", { first_name: "Sam", last_name: "Super" }, "superadmin");
  await addPerson(hipCheck, "hipcheck@example.test", { first_name: "Hip", last_name: "Check" });
  await addPerson(owned, "owned@example.test", { first_name: "Olive", last_name: "Owner" });
  originals.user = identity.user;
  originals.deleteUser = supabase.auth.admin.deleteUser;
  originals.listUsers = supabase.auth.admin.listUsers;
  originals.updateUserById = supabase.auth.admin.updateUserById;
  identity.user = async (value) => {
    const user = providerUsers.get(subject(value));
    return user ? { data: { user }, error: null } : { data: { user: null }, error: { status: 401 } };
  };
  supabase.auth.admin.listUsers = async () => ({ data: { users: [...providerUsers.values()] }, error: null });
  supabase.auth.admin.updateUserById = async () => ({ data: { user: {} }, error: null });
  supabase.auth.admin.deleteUser = async (id) => {
    deletedUsers.push(id);
    providerUsers.delete(id);
    await db.query("delete from auth.users where id=$1", [id]);
    return { data: { user: {} }, error: null };
  };
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  identity.user = originals.user;
  supabase.auth.admin.deleteUser = originals.deleteUser;
  supabase.auth.admin.listUsers = originals.listUsers;
  supabase.auth.admin.updateUserById = originals.updateUserById;
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

test("account search helpers match names and emails and keep staff guards", () => {
  assert.equal(escapeLike("Hip_Check%"), "Hip\\_Check\\%");
  assert.equal(
    accountMatchesQuery({ first_name: "Hip", last_name: "Check", email: "hipcheck@example.test" }, "Hip Check"),
    true,
  );
  assert.equal(
    accountMatchesQuery({ first_name: "Hip", last_name: "Check", email: "hipcheck@example.test" }, "HIPCHECK"),
    true,
  );
  assert.equal(
    accountMatchesQuery({ first_name: "Hip", last_name: "Check", email: "hipcheck@example.test" }, "Casey"),
    false,
  );
  assert.equal(canManageAccount({ id: admin, role: "admin", platformRole: "admin" }, { id: hipCheck, platform_role: "customer" }), true);
  assert.equal(canManageAccount({ id: admin, role: "admin", platformRole: "admin" }, { id: admin, platform_role: "admin" }), false);
  assert.equal(canManageAccount({ id: admin, role: "admin", platformRole: "admin" }, { id: otherAdmin, platform_role: "admin" }), false);
  assert.equal(canManageAccount({ id: admin, role: "admin", platformRole: "admin" }, { id: superadmin, platform_role: "superadmin" }), false);
  assert.equal(canManageAccount({ id: superadmin, role: "superadmin", platformRole: "superadmin" }, { id: otherAdmin, platform_role: "admin" }), true);
});

test("an admin can search accounts, including a full name past the default list", async () => {
  await db.query("update public.accounts set created_at = '2020-01-01T00:00:00Z' where id=$1", [hipCheck]);
  for (let i = 0; i < 201; i++) {
    const id = `aaaaaaaa-aaaa-4aaa-8aaa-${String(i).padStart(12, "0")}`;
    await addPerson(id, `filler${i}@example.test`, { first_name: "Filler", last_name: `N${i}` });
  }
  const listed = await call(admin, "/api/admin/accounts");
  assert.equal(listed.status, 200);
  assert.equal(listed.data.accounts.length, 200);
  assert.equal(listed.data.accounts.some((row) => row.id === hipCheck), false);
  const found = await call(admin, "/api/admin/accounts?q=" + encodeURIComponent("Hip Check"));
  assert.equal(found.status, 200);
  assert.equal(found.data.accounts.length, 1);
  assert.equal(found.data.accounts[0].id, hipCheck);
  assert.equal(found.data.accounts[0].name, "Hip Check");
  const byEmail = await call(superadmin, "/api/admin/accounts?q=HIPCHECK@example");
  assert.equal(byEmail.data.accounts[0].email, "hipcheck@example.test");
  assert.equal((await call(customer, "/api/admin/accounts?q=Hip")).status, 403);
  assert.equal((await call(admin, "/api/admin/accounts?q=" + "x".repeat(121))).status, 400);
});

test("an admin cannot suspend or delete self, another admin, or a superadmin", async () => {
  assert.equal((await call(admin, `/api/admin/accounts/${admin}/status`, { body: { status: "suspended" } })).status, 403);
  assert.equal((await call(admin, `/api/admin/accounts/${otherAdmin}/status`, { body: { status: "suspended" } })).status, 403);
  assert.equal((await call(admin, `/api/admin/accounts/${superadmin}/status`, { body: { status: "suspended" } })).status, 403);
  assert.equal((await call(admin, `/api/admin/accounts/${admin}`, { method: "DELETE" })).status, 403);
  assert.equal((await call(admin, `/api/admin/accounts/${otherAdmin}`, { method: "DELETE" })).status, 403);
  assert.equal((await call(admin, `/api/admin/accounts/${superadmin}`, { method: "DELETE" })).status, 403);
  assert.equal((await call(superadmin, `/api/admin/accounts/${superadmin}`, { method: "DELETE" })).status, 403);
  assert.equal((await call(customer, `/api/admin/accounts/${hipCheck}`, { method: "DELETE" })).status, 403);
  const stillThere = await db.query("select id from public.accounts where id=$1", [otherAdmin]);
  assert.equal(stillThere.rows.length, 1);
});

test("deleting a fake member clears blocking foreign keys and removes the sign-in identity", async () => {
  const horse = await db.query(
    "insert into public.racing_horses(name,sire,dam) values('Hip Horse','Sire','Dam') returning id",
  );
  const hip = await db.query(
    `insert into public.auction_hip_index(house,sale_code,sale_name,hip,sire,dam,sire_key,dam_key)
     values('keeneland','JAN26','January Sale','12','Sire','Dam','sire','dam') returning id`,
  );
  await db.query(
    `insert into public.auction_hip_suggestions(hip_index_id,horse_id,status,confirmed_by,confirmed_at)
     values($1,$2,'confirmed',$3,now())`,
    [hip.rows[0].id, horse.rows[0].id, hipCheck],
  );
  await db.query("insert into public.racing_notes(user_id,title,body) values($1,'Note','Keep')", [owned]);
  await db.query(
    "insert into public.member_stables(name,owner_id) values('Olive Barn',$1)",
    [owned],
  );

  const removed = await call(admin, `/api/admin/accounts/${hipCheck}`, {
    method: "DELETE",
    body: { reason: "Fake member" },
  });
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.data, {
    ok: true,
    deleted: true,
    account: { id: hipCheck, email: "hipcheck@example.test", name: "Hip Check" },
  });
  assert.deepEqual(deletedUsers, [hipCheck]);
  assert.equal((await db.query("select id from public.accounts where id=$1", [hipCheck])).rows.length, 0);
  assert.equal((await db.query("select id from auth.users where id=$1", [hipCheck])).rows.length, 0);
  const suggestion = await db.query("select confirmed_by,status from public.auction_hip_suggestions where horse_id=$1", [
    horse.rows[0].id,
  ]);
  assert.equal(suggestion.rows[0].confirmed_by, null);
  assert.equal(suggestion.rows[0].status, "confirmed");
  const events = await db.query(
    "select actor_id,detail from public.account_events where event='account.deleted' and account_id=$1",
    [hipCheck],
  );
  assert.equal(events.rows.length, 1);
  assert.equal(events.rows[0].actor_id, admin);
  assert.equal(events.rows[0].detail.email, "hipcheck@example.test");
  assert.equal(events.rows[0].detail.name, "Hip Check");
  assert.equal(events.rows[0].detail.reason, "Fake member");

  const ownerGone = await call(superadmin, `/api/admin/accounts/${owned}`, { method: "DELETE", body: {} });
  assert.equal(ownerGone.status, 200);
  assert.equal((await db.query("select id from public.accounts where id=$1", [owned])).rows.length, 0);
  assert.equal((await db.query("select id from public.racing_notes where user_id=$1", [owned])).rows.length, 0);
  assert.equal((await db.query("select id from public.member_stables where owner_id=$1", [owned])).rows.length, 0);
});

test("a superadmin can delete another admin account", async () => {
  const removed = await call(superadmin, `/api/admin/accounts/${otherAdmin}`, { method: "DELETE" });
  assert.equal(removed.status, 200);
  assert.equal(removed.data.account.email, "other-admin@example.test");
  assert.equal((await db.query("select id from public.accounts where id=$1", [otherAdmin])).rows.length, 0);
});
