const { describe, test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
process.env.RACING_CHALLENGE_ALLOWED_USER_IDS = "";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { CHALLENGE_DEMO_OWNERS, seedChallenge } = require("../dist/lib/challenge/seed");
const { refreshChallengeFromStayblz } = require("../dist/lib/challenge/sync");
const {
  RACING_CHALLENGE_DEFAULT_USER_ID,
  racingChallengeAllowedUserIds,
} = require("../dist/middleware/racingChallengeAccess");

const JASON_ID = "fee2bc5f-3d44-4e28-a92f-635c3e97876a";
const OTHER_ID = "c0a10001-1111-4111-8111-111111111111";
const ADMIN_ID = "c0a1ad00-1111-4111-8111-111111111111";

const GATED = [
  ["GET", "/api/challenge/leaderboard"],
  ["GET", "/api/challenge/pool-summary"],
  ["GET", "/api/challenge/config"],
  ["GET", "/api/challenge/slots"],
  ["GET", "/api/challenge/pricing-quote?role=stallion&maresBred=30"],
  ["GET", "/api/challenge/activity"],
  ["GET", "/api/challenge/nomination-catalog"],
  ["GET", "/api/challenge/my-barn"],
  ["GET", "/api/challenge/my-slots"],
  ["GET", "/api/challenge/payout-ledger"],
  ["GET", "/api/challenge/verifications/mine"],
  ["GET", "/api/challenge/signatures/me"],
  ["GET", "/api/challenge/w9/me"],
  ["GET", "/api/challenge/admin/verifications"],
  ["GET", "/api/challenge/admin/w9"],
  ["POST", "/api/challenge/nominate"],
  ["POST", "/api/challenge/verifications"],
  ["POST", "/api/challenge/signatures"],
  ["POST", "/api/challenge/w9"],
  ["POST", "/api/challenge/cron/equibase-sync"],
  ["POST", "/api/challenge/quarter/lock-and-disburse"],
  ["PATCH", "/api/challenge/admin/config"],
  ["GET", "/api/challenge/horses/00000000-0000-4000-8000-000000000000"],
  ["POST", "/api/challenge/slots/00000000-0000-4000-8000-000000000000/swap-stallion"],
  ["POST", "/api/challenge/slots/00000000-0000-4000-8000-000000000000/transfer"],
  ["POST", "/api/challenge/admin/verifications/00000000-0000-4000-8000-000000000000/review"],
  ["POST", "/api/challenge/admin/w9/00000000-0000-4000-8000-000000000000/review"],
];

let database, db, server, origin, jason, other, admin;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id, email) values ($1, $2)", [JASON_ID, "jason@supremeqracing.com"]);
  await db.query("update accounts set first_name='Jason', last_name='Berry' where id=$1", [JASON_ID]);
  for (const owner of CHALLENGE_DEMO_OWNERS) {
    await db.query("insert into auth.users(id, email) values ($1, $2)", [owner.id, owner.email]);
    await db.query("update accounts set first_name=$2, last_name=$3 where id=$1", [owner.id, owner.first, owner.last]);
  }
  await db.query("insert into auth.users(id, email) values ($1, $2)", [ADMIN_ID, "challenge.admin@example.test"]);
  await db.query("update accounts set platform_role='admin', first_name='Ada', last_name='Admin' where id=$1", [ADMIN_ID]);
  await seedChallenge({ ownerIds: CHALLENGE_DEMO_OWNERS.map((owner) => owner.id) });
  jason = auth.createSession({
    id: JASON_ID,
    username: "jason@supremeqracing.com",
    displayName: "Jason Berry",
    role: "member",
    email: "jason@supremeqracing.com",
  });
  other = auth.createSession({
    id: OTHER_ID,
    username: CHALLENGE_DEMO_OWNERS[0].email,
    displayName: "Riley Hart",
    role: "member",
    email: CHALLENGE_DEMO_OWNERS[0].email,
  });
  admin = auth.createSession({
    id: ADMIN_ID,
    username: "challenge.admin@example.test",
    displayName: "Ada Admin",
    role: "admin",
    email: "challenge.admin@example.test",
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  auth.destroySession(jason);
  auth.destroySession(other);
  auth.destroySession(admin);
  await new Promise((resolve) => server.close(resolve));
});

async function call(method, path, token) {
  const headers = {};
  if (token) headers.authorization = "Bearer " + token;
  if (method !== "GET") headers["content-type"] = "application/json";
  const res = await fetch(origin + path, {
    method,
    headers,
    body: method === "GET" ? undefined : "{}",
  });
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body };
}

describe("racing challenge access", { concurrency: 1 }, () => {
test("unset allowlist defaults to Jason Berry only", () => {
  assert.equal(RACING_CHALLENGE_DEFAULT_USER_ID, JASON_ID);
  assert.deepEqual([...racingChallengeAllowedUserIds()], [JASON_ID]);
});

test("anonymous callers get 404 on every gated Challenge route", async () => {
  for (const [method, path] of GATED) {
    const { status, body } = await call(method, path);
    assert.equal(status, 404, `${method} ${path}`);
    assert.equal(body.error, "Not found.");
    assert.equal(body.code, undefined);
  }
});

test("a signed-in account that is not allowlisted gets 404, including an admin", async () => {
  for (const [method, path] of GATED) {
    const member = await call(method, path, other);
    assert.equal(member.status, 404, `member ${method} ${path}`);
    const staff = await call(method, path, admin);
    assert.equal(staff.status, 404, `admin ${method} ${path}`);
  }
});

test("Jason can read the Challenge leaderboard, nominate path, payout ledger, and W-9", async () => {
  const board = await call("GET", "/api/challenge/leaderboard?quarter=2027-Q1&division=2YO_CG", jason);
  assert.equal(board.status, 200);
  assert.ok(Array.isArray(board.body.horses));

  const catalog = await call("GET", "/api/challenge/nomination-catalog", jason);
  assert.equal(catalog.status, 200);

  const ledger = await call("GET", "/api/challenge/payout-ledger?quarter=2027-Q1", jason);
  assert.equal(ledger.status, 200);

  const w9 = await call("GET", "/api/challenge/w9/me", jason);
  assert.equal(w9.status, 200);

  const nominate = await call("POST", "/api/challenge/nominate", jason);
  assert.notEqual(nominate.status, 404);
  assert.notEqual(nominate.status, 401);
});

test("RACING_CHALLENGE_ALLOWED_USER_IDS can add another account without opening the routes to everyone", async () => {
  process.env.RACING_CHALLENGE_ALLOWED_USER_IDS = `${JASON_ID}, ${OTHER_ID}`;
  try {
    const allowed = await call("GET", "/api/challenge/config", other);
    assert.equal(allowed.status, 200);
    const blocked = await call("GET", "/api/challenge/config", admin);
    assert.equal(blocked.status, 404);
  } finally {
    process.env.RACING_CHALLENGE_ALLOWED_USER_IDS = "";
  }
});

test("Stripe webhook stays reachable without a Challenge session", async () => {
  const res = await fetch(origin + "/api/challenge/webhook", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.error, "Invalid webhook.");
});

test("internal Stayblz Challenge sync still runs without an allowlisted HTTP caller", async () => {
  const synced = await refreshChallengeFromStayblz({ raceDate: "2027-03-27" });
  assert.ok(synced === null || typeof synced === "object");
});
});
