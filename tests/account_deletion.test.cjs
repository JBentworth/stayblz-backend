const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "false";
process.env.FEATURE_ACCOUNT_DELETION = "on";
const { app } = require("../dist/app");
const { supabase } = require("../dist/lib/supabase");
const { identity } = require("../dist/lib/identity");
const { accountDeletionOn, featureFlags } = require("../dist/lib/features");
const { installDatabase } = require("./support/pgrest.cjs");

const owner = "11111111-1111-4111-8111-111111111111";
const partner = "22222222-2222-4222-8222-222222222222";
const loner = "33333333-3333-4333-8333-333333333333";
const keeper = "44444444-4444-4444-8444-444444444444";
const superadmin = "55555555-5555-4555-8555-555555555555";
const providerUsers = new Map();
let database, db, server, origin;
const originals = {};
const banned = [];

const token = (id) =>
  "h." + Buffer.from(JSON.stringify({ sub: id, aal: "aal1" })).toString("base64url") + ".s";
const subject = (value) =>
  JSON.parse(Buffer.from(value.split(".")[1], "base64url").toString()).sub;

async function call(id, path, { body, method, headers } = {}) {
  const response = await fetch(origin + path, {
    method: method ?? (body ? "POST" : "GET"),
    headers: {
      "Content-Type": "application/json",
      ...(id ? { Cookie: "stayblz_access=" + token(id) } : {}),
      ...(headers ?? {}),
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
  await addPerson(owner, "owner@example.test", { first_name: "Olive", last_name: "Owner" });
  await addPerson(partner, "partner@example.test", { first_name: "Pat", last_name: "Partner" });
  await addPerson(loner, "loner@example.test", { first_name: "Lee", last_name: "Loner" });
  await addPerson(keeper, "keeper@example.test", { first_name: "Kim", last_name: "Keeper" });
  await addPerson(superadmin, "owner-admin@example.test", { first_name: "Sam", last_name: "Super" }, "superadmin");

  originals.user = identity.user;
  originals.client = identity.client;
  originals.signOut = supabase.auth.admin.signOut;
  originals.updateUserById = supabase.auth.admin.updateUserById;
  identity.user = async (value) => {
    const user = providerUsers.get(subject(value));
    return user ? { data: { user }, error: null } : { data: { user: null }, error: { status: 401 } };
  };
  identity.client = () => ({
    auth: {
      signInWithPassword: async ({ password }) =>
        password === "Good-Password-1"
          ? { data: { user: { id: "ok" }, session: {} }, error: null }
          : { data: { user: null, session: null }, error: { message: "bad" } },
    },
  });
  supabase.auth.admin.signOut = async () => ({ data: {}, error: null });
  supabase.auth.admin.updateUserById = async (id, attrs) => {
    banned.push({ id, attrs });
    return { data: { user: {} }, error: null };
  };

  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  identity.user = originals.user;
  identity.client = originals.client;
  supabase.auth.admin.signOut = originals.signOut;
  supabase.auth.admin.updateUserById = originals.updateUserById;
  delete process.env.FEATURE_ACCOUNT_DELETION;
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

test("account deletion stays off unless the flag is exactly on", () => {
  const previous = process.env.FEATURE_ACCOUNT_DELETION;
  process.env.FEATURE_ACCOUNT_DELETION = "ON";
  assert.equal(accountDeletionOn(), false);
  process.env.FEATURE_ACCOUNT_DELETION = "true";
  assert.equal(accountDeletionOn(), false);
  process.env.FEATURE_ACCOUNT_DELETION = "on";
  assert.equal(accountDeletionOn(), true);
  assert.equal(featureFlags().accountDeletion, true);
  process.env.FEATURE_ACCOUNT_DELETION = previous;
});

test("deletion routes hide when the flag is off and refuse a signed-out caller", async () => {
  assert.equal((await call(null, "/api/me/deletion")).status, 401);
  assert.equal((await call(null, "/api/me/deletion", { body: { confirm: "DELETE", password: "Good-Password-1" } })).status, 401);
  process.env.FEATURE_ACCOUNT_DELETION = "off";
  assert.equal((await call(owner, "/api/me/deletion")).status, 404);
  process.env.FEATURE_ACCOUNT_DELETION = "on";
});

test("preview lists a shared barn and a horse kept for a caretaker", async () => {
  const barn = await db.query("select public.create_member_stable($1,$2,$3) as id", [owner, "Shared Barn", "Olive Owner"]);
  await db.query(
    "insert into public.stable_memberships(stable_id,user_id,display_name,role) values($1,$2,'Pat Partner','manager')",
    [barn.rows[0].id, partner],
  );
  const horse = await db.query(
    "insert into public.owner_horses(owner_id,name) values($1,'Care Horse') returning id",
    [owner],
  );
  await db.query(
    `insert into public.care_providers(horse_id,provider_type,account_id,access,status,created_by)
     values($1,'trainer',$2,'view','active',$3)`,
    [horse.rows[0].id, keeper, owner],
  );
  const preview = await call(owner, "/api/me/deletion");
  assert.equal(preview.status, 200);
  assert.equal(preview.data.confirmPhrase, "DELETE");
  assert.equal(preview.data.sharedStables[0].name, "Shared Barn");
  assert.equal(preview.data.horsesKeptForOthers[0].name, "Care Horse");
});

test("a signed-in member can delete only their own account after confirm and password", async () => {
  assert.equal((await call(loner, "/api/me/deletion", { body: { confirm: "please" } })).status, 400);
  assert.equal(
    (await call(loner, "/api/me/deletion", { body: { confirm: "DELETE", password: "wrong-password" } })).status,
    401,
  );
  assert.equal((await call(loner, "/api/me/deletion", { body: { confirm: "DELETE" } })).status, 401);

  await db.query("insert into public.racing_notes(user_id,title,body) values($1,'Secret','Mine')", [loner]);
  const chat = await db.query(
    `insert into public.personal_conversations(title,created_by,member_ids,member_names)
     values('Hello',$1,$2,$3) returning id`,
    [loner, [loner, partner], JSON.stringify({ [loner]: "Lee Loner", [partner]: "Pat Partner" })],
  );
  await db.query(
    `insert into public.personal_messages(conversation_id,sender_id,sender,body,client_id)
     values($1,$2,'Lee Loner','Keep this for Pat',$3)`,
    [chat.rows[0].id, loner, "66666666-6666-4666-8666-666666666666"],
  );
  await db.query("insert into public.owner_horses(owner_id,name) values($1,'Only Mine')", [loner]);

  const gone = await call(loner, "/api/me/deletion", {
    body: { confirm: "DELETE", password: "Good-Password-1" },
    headers: { "Idempotency-Key": "loner-1" },
  });
  assert.equal(gone.status, 200, JSON.stringify(gone.data));
  assert.equal(gone.data.deleted, true);

  const account = await db.query("select email,first_name,last_name,status,bio from public.accounts where id=$1", [loner]);
  assert.equal(account.rows[0].status, "closed");
  assert.equal(account.rows[0].email, "");
  assert.equal(account.rows[0].first_name, "Deleted");
  assert.equal(account.rows[0].last_name, "user");
  assert.equal((await db.query("select id from public.racing_notes where user_id=$1", [loner])).rows.length, 0);
  assert.equal((await db.query("select id from public.owner_horses where owner_id=$1", [loner])).rows.length, 0);
  const message = await db.query("select sender,body from public.personal_messages where conversation_id=$1", [
    chat.rows[0].id,
  ]);
  assert.equal(message.rows[0].sender, "Deleted user");
  assert.equal(message.rows[0].body, "Keep this for Pat");
  const names = await db.query("select member_names from public.personal_conversations where id=$1", [chat.rows[0].id]);
  assert.equal(names.rows[0].member_names[loner], "Deleted user");
  assert.equal((await call(loner, "/api/me/deletion")).status, 403);
  assert.equal(banned.some((row) => row.id === loner), true);
});

test("a shared barn is handed to the remaining manager and a cared-for horse stays", async () => {
  const gone = await call(owner, "/api/me/deletion", {
    body: { confirm: "DELETE", password: "Good-Password-1" },
  });
  assert.equal(gone.status, 200, JSON.stringify(gone.data));
  assert.equal(gone.data.transferredStables[0].newOwnerId, partner);
  const barn = await db.query("select owner_id from public.member_stables where name='Shared Barn'");
  assert.equal(barn.rows[0].owner_id, partner);
  const horse = await db.query("select owner_id,visibility from public.owner_horses where name='Care Horse'");
  assert.equal(horse.rows.length, 1);
  assert.equal(horse.rows[0].owner_id, owner);
  const care = await db.query("select status from public.care_providers where account_id=$1", [keeper]);
  assert.equal(care.rows[0].status, "active");
});

test("a superadmin cannot delete their own account from the app", async () => {
  const refused = await call(superadmin, "/api/me/deletion", {
    body: { confirm: "DELETE", password: "Good-Password-1" },
  });
  assert.equal(refused.status, 403);
  const still = await db.query("select status from public.accounts where id=$1", [superadmin]);
  assert.equal(still.rows[0].status, "active");
});
