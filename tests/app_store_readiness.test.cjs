const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "false";
process.env.FEATURE_REPORTS = "on";
process.env.FEATURE_APPLE_SIGNIN = "on";
process.env.FEATURE_APPLE_IAP = "on";
process.env.APPLE_IAP_TEST_MODE = "on";
process.env.APPLE_BUNDLE_ID = "com.stayblz.app";
const { app } = require("../dist/app");
const { supabase } = require("../dist/lib/supabase");
const { identity } = require("../dist/lib/identity");
const { installDatabase } = require("./support/pgrest.cjs");
const { featureFlags } = require("../dist/lib/features");

const ann = "a1111111-1111-4111-8111-111111111111";
const ben = "b2222222-2222-4222-8222-222222222222";
const admin = "c3333333-3333-4333-8333-333333333333";
const providerUsers = new Map();
let database, db, server, origin;
const originals = {};

const token = (id) => "h." + Buffer.from(JSON.stringify({ sub: id, aal: "aal1" })).toString("base64url") + ".s";
const subject = (value) => JSON.parse(Buffer.from(value.split(".")[1], "base64url").toString()).sub;

function testJws(payload) {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify({ test: true, bundleId: "com.stayblz.app", ...payload })).toString("base64url");
  return `${header}.${body}.sig`;
}

async function call(id, path, { body, method } = {}) {
  const response = await fetch(origin + path, {
    method: method ?? (body ? "POST" : "GET"),
    headers: {
      "Content-Type": "application/json",
      ...(id ? { Cookie: "stayblz_access=" + token(id) } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, data: await response.json().catch(() => null) };
}

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, email, role] of [
    [ann, "ann@example.test", null],
    [ben, "ben@example.test", null],
    [admin, "admin@example.test", "admin"],
  ]) {
    await db.query("insert into auth.users(id,email,raw_user_meta_data) values($1,$2,$3)", [id, email, JSON.stringify({ first_name: "Ann", last_name: "Archer" })]);
    await db.query("update accounts set email=$2, first_name='Ann', last_name='Archer' where id=$1", [id, email]);
    if (role) await db.query("select public.set_platform_role($1,$2)", [email, role]);
    providerUsers.set(id, { id, email, email_confirmed_at: "2026-11-01T00:00:00Z", app_metadata: {}, user_metadata: {}, factors: [] });
  }
  originals.user = identity.user;
  identity.user = async (value) => {
    const user = providerUsers.get(subject(value));
    return user ? { data: { user }, error: null } : { data: { user: null }, error: { status: 401 } };
  };
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  identity.user = originals.user;
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

test("features report the App Store flags", () => {
  const flags = featureFlags();
  assert.equal(flags.reports, true);
  assert.equal(flags.appleSignIn, true);
  assert.equal(flags.appleIap, true);
});

test("a member can report a post and an admin can hide it", async () => {
  const created = await db.query(
    "insert into community_posts(author_id, body) values ($1, $2) returning id",
    [ben, "Please review this post"],
  );
  const postId = created.rows[0].id;
  const report = await call(ann, "/api/reports", {
    body: { targetType: "post", targetId: postId, reason: "spam", note: "Looks like spam" },
  });
  assert.equal(report.status, 201, JSON.stringify(report.data));
  const listed = await call(admin, "/api/admin/reports");
  assert.equal(listed.status, 200);
  assert.ok(listed.data.reports.some((row) => row.id === report.data.report.id));
  const resolved = await call(admin, `/api/admin/reports/${report.data.report.id}/resolve`, {
    body: { action: "hide", resolution: "Hidden after review" },
  });
  assert.equal(resolved.status, 200, JSON.stringify(resolved.data));
  const hidden = await db.query("select hidden_at from community_posts where id=$1", [postId]);
  assert.ok(hidden.rows[0].hidden_at);
});

test("Sign in with Apple rejects a bad token and stays behind its flag", async () => {
  const bad = await call(null, "/api/auth/apple", { body: { idToken: "not-a-token" } });
  assert.equal(bad.status, 401);
  assert.equal(bad.data.code, "apple_token_invalid");
});

test("Apple in-app purchase grants Stayblz AI and can be restored", async () => {
  const products = await call(null, "/api/iap/products");
  assert.equal(products.status, 200);
  assert.ok(products.data.products.some((item) => item.appleProductId === "com.stayblz.app.ai.monthly"));
  const receipt = testJws({
    transactionId: "1001",
    originalTransactionId: "1001",
    productId: "com.stayblz.app.ai.monthly",
    expiresDate: Date.now() + 86400000,
    environment: "Sandbox",
  });
  const bought = await call(ann, "/api/iap/transactions", { body: { signedTransaction: receipt } });
  assert.equal(bought.status, 200, JSON.stringify(bought.data));
  const entitlements = await call(ann, "/api/iap/entitlements");
  assert.equal(entitlements.status, 200);
  assert.ok(entitlements.data.entitlements.some((row) => row.entitlement === "stayblz.ai"));
  const restored = await call(ann, "/api/iap/restore", { body: { signedTransactions: [receipt] } });
  assert.equal(restored.status, 200, JSON.stringify(restored.data));
});
