const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const usage = require("../dist/lib/claimGameUsage");

const member = "a1111111-1111-4111-8111-111111111111";
const other = "b2222222-2222-4222-8222-222222222222";
const adminId = "c3333333-3333-4333-8333-333333333333";
const superId = "d4444444-4444-4444-8444-444444444444";
const paid = "e5555555-5555-4555-8555-555555555555";

const NOW = Date.parse("2027-01-01T16:00:00.000Z");

function daysAgo(days, hours = 0) {
  return new Date(NOW - days * 24 * 60 * 60 * 1000 - hours * 60 * 60 * 1000).toISOString();
}

const tables = {
  accounts: [
    { id: member, platform_role: "customer" },
    { id: other, platform_role: "customer" },
    { id: adminId, platform_role: "admin" },
    { id: superId, platform_role: "superadmin" },
    { id: paid, platform_role: "customer" },
  ],
  claim_game_consents: [
    { id: "c1", user_id: member, accepted_at: daysAgo(40) },
    { id: "c2", user_id: member, accepted_at: daysAgo(2) },
    { id: "c3", user_id: other, accepted_at: daysAgo(3) },
    { id: "c4", user_id: paid, accepted_at: daysAgo(10) },
    { id: "c5", user_id: adminId, accepted_at: daysAgo(1) },
    { id: "c6", user_id: superId, accepted_at: daysAgo(1) },
  ],
  claim_game_watchlist: [
    { id: "w1", user_id: member, created_at: daysAgo(2) },
    { id: "w2", user_id: member, created_at: daysAgo(20) },
    { id: "w3", user_id: other, created_at: daysAgo(1) },
    { id: "w4", user_id: adminId, created_at: daysAgo(1) },
    { id: "w5", user_id: paid, created_at: daysAgo(45) },
  ],
  billing_subscriptions: [
    { id: "s1", account_id: paid, plan_id: "stayblz_pro", status: "active" },
    { id: "s2", account_id: member, plan_id: "claim_game_pro", status: "canceled" },
    { id: "s3", account_id: other, plan_id: "tv_month", status: "active" },
    { id: "s4", account_id: adminId, plan_id: "stayblz_pro", status: "active" },
    { id: "s5", account_id: member, plan_id: "claim_game_pro", status: "active" },
  ],
  billing_catalog: [
    { id: "stayblz_pro", family: "pro", features: ["pro", "claim_game"] },
    { id: "claim_game_pro", family: "claim_game", features: ["claim_game"] },
    { id: "tv_month", family: "tv", features: ["tv"] },
  ],
};

let server, origin, memberToken, adminToken, superToken;
let fromCalls = 0;
const originalFrom = supabase.from.bind(supabase);

function query(table) {
  const state = { filters: [], order: null, range: null, missing: tables[table] == null };
  const builder = {
    select() {
      return builder;
    },
    order(column, options) {
      state.order = { column, ascending: options?.ascending !== false };
      return builder;
    },
    range(from, to) {
      state.range = [from, to];
      return builder;
    },
    in(column, values) {
      state.filters.push((row) => values.includes(row[column]));
      return builder;
    },
    eq(column, value) {
      state.filters.push((row) => row[column] === value);
      return builder;
    },
    then(resolve, reject) {
      try {
        fromCalls += 1;
        if (state.missing) {
          resolve({ data: null, error: { code: "42P01", message: `relation "${table}" does not exist` } });
          return;
        }
        let rows = [...tables[table]];
        for (const filter of state.filters) rows = rows.filter(filter);
        if (state.order) {
          const { column, ascending } = state.order;
          rows.sort((a, b) => String(a[column]).localeCompare(String(b[column])) * (ascending ? 1 : -1));
        }
        if (state.range) rows = rows.slice(state.range[0], state.range[1] + 1);
        resolve({ data: rows, error: null });
      } catch (error) {
        reject(error);
      }
    },
  };
  return builder;
}

async function call(path, who) {
  const headers = { "Content-Type": "application/json" };
  if (who) headers.Authorization = "Bearer " + who;
  const response = await fetch(origin + path, { headers });
  const data = await response.json();
  return { status: response.status, data };
}

before(async () => {
  supabase.from = (table) => query(table);
  memberToken = auth.createSession({
    id: member,
    username: "ann@example.test",
    displayName: "Ann Archer",
    role: "member",
    email: "ann@example.test",
  });
  adminToken = auth.createSession({
    id: adminId,
    username: "jay@example.test",
    displayName: "Jay Admin",
    role: "admin",
    email: "jay@example.test",
  });
  superToken = auth.createSession({
    id: superId,
    username: "sam@example.test",
    displayName: "Sam Super",
    role: "superadmin",
    email: "sam@example.test",
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  supabase.from = originalFrom;
  for (const session of [memberToken, adminToken, superToken]) auth.destroySession(session);
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  usage.clearClaimGameUsageCache();
  fromCalls = 0;
});

test("computeClaimGameUsage uses first-consent dates, saved targets, and paid plans, and skips admins", () => {
  const body = usage.computeClaimGameUsage({
    now: NOW,
    admins: tables.accounts,
    consents: tables.claim_game_consents,
    targets: tables.claim_game_watchlist,
    subscriptions: tables.billing_subscriptions,
    catalog: tables.billing_catalog,
  });
  assert.equal(body.adminCount, 2);
  assert.equal(body.totalConsentedUsers, 3);
  assert.equal(body.consentsLast7d, 1);
  assert.equal(body.consentsLast30d, 2);
  assert.deepEqual(body.firstConsentDates, [daysAgo(40), daysAgo(10), daysAgo(3)]);
  assert.equal(body.usersWithSavedTargets, 3);
  assert.equal(body.totalSavedTargets, 4);
  assert.equal(body.targetsSavedLast7d, 2);
  assert.equal(body.targetsSavedLast30d, 3);
  assert.equal(body.paidSubscribers, 2);
  assert.equal(body.activeUsersLast7d, null);
  assert.equal(body.activeUsersLast30d, null);
  assert.equal(body.returningUsersLast30d, null);
  assert.equal(body.weekly.length, 8);
  assert.ok(body.notes.some((note) => /No Claim Game activity or event log exists/.test(note)));
  const firstConsentWeeks = body.weekly.reduce((sum, week) => sum + week.firstConsents, 0);
  const targetWeeks = body.weekly.reduce((sum, week) => sum + week.targetsSaved, 0);
  assert.equal(firstConsentWeeks, 3);
  assert.equal(targetWeeks, 4);
});

test("GET /api/admin/claim-game/usage is 401 signed out and 403 for a member", async () => {
  const signedOut = await call("/api/admin/claim-game/usage");
  assert.equal(signedOut.status, 401);
  const memberRead = await call("/api/admin/claim-game/usage", memberToken);
  assert.equal(memberRead.status, 403);
});

test("GET /api/admin/claim-game/usage answers admins and superadmins from mocked rows", async () => {
  const adminRead = await call("/api/admin/claim-game/usage", adminToken);
  assert.equal(adminRead.status, 200);
  assert.equal(adminRead.data.adminCount, 2);
  assert.equal(adminRead.data.totalConsentedUsers, 3);
  assert.equal(adminRead.data.paidSubscribers, 2);
  assert.equal(adminRead.data.activeUsersLast7d, null);
  assert.equal(adminRead.data.usersWithSavedTargets, 3);
  const superRead = await call("/api/admin/claim-game/usage", superToken);
  assert.equal(superRead.status, 200);
  assert.equal(superRead.data.totalSavedTargets, 4);
});

test("usage counts stay in memory for 60 seconds", async () => {
  const first = await call("/api/admin/claim-game/usage", adminToken);
  assert.equal(first.status, 200);
  const afterFirst = fromCalls;
  assert.ok(afterFirst >= 5);
  tables.claim_game_watchlist.push({ id: "w6", user_id: other, created_at: daysAgo(0) });
  const cached = await call("/api/admin/claim-game/usage", adminToken);
  assert.equal(cached.status, 200);
  assert.equal(fromCalls, afterFirst);
  assert.equal(cached.data.totalSavedTargets, first.data.totalSavedTargets);
  tables.claim_game_watchlist.pop();
});
