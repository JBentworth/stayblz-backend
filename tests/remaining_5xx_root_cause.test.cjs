// Regression: after #669, first-load 503s and ~5.4s barn-office 500s remained.
// Account checks shared the live PostgREST gate, a busy gate was remembered as a
// 5s auth outage, late-fees/day-rates/care-approvals mapped busy reads to 500,
// horse-handoffs retried a busy list, and Claim Game trainer finishes ran with no budget.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
process.env.FEATURE_BARN_ASSISTANT = "on";
process.env.FEATURE_CLAIM_GAME_TRACK_TRAINERS = "on";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { identity } = require("../dist/lib/identity");
const { supabase } = require("../dist/lib/supabase");
const { accountStore } = require("../dist/lib/accounts");
const { DatabaseBusyError, databaseFetch, resetDatabaseGate, runAsPriorityRead, runAsHttp } = require("../dist/lib/dbGate");
const { isTransientDbFailure } = require("../dist/lib/dbBusy");
const trainers = require("../dist/lib/claimGameTrackTrainers");
const card = require("../dist/lib/claimGameTrainerCard");
const { trackLookupAliases } = require("../dist/lib/trackNames");
const handoffs = require("../dist/lib/horseHandoffs");

const ann = "a1111111-1111-4111-8111-111111111111";
let database, db, server, origin, token, stableA;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id, email) values ($1, $2)", [ann, "ann-remain@example.test"]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4, platform_role='admin' where id=$1", [
    ann,
    "ann-remain@example.test",
    "Ann",
    "Remain",
  ]);
  stableA = (await db.query("insert into member_stables(name, owner_id) values ('Remain Barn', $1) returning id", [ann])).rows[0].id;
  await db.query("insert into stable_memberships(stable_id, user_id, display_name, role) values ($1, $2, 'Ann Remain', 'owner')", [
    stableA,
    ann,
  ]);
  token = auth.createSession({
    id: ann,
    username: "ann-remain@example.test",
    displayName: "Ann Remain",
    role: "admin",
    email: "ann-remain@example.test",
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  auth.destroySession(token);
  trainers.setTrackTrainersClock(null);
  trainers.clearTrackTrainerCache();
  card.holdTrainerMeta(null);
  card.forgetClaimTrainerCache();
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, { who = token, stable = stableA, method = "GET" } = {}) {
  const headers = { "User-Agent": "StayblzTest/1" };
  if (who) headers.Authorization = "Bearer " + who;
  if (stable) headers["X-Stayblz-Stable"] = stable;
  const response = await fetch(origin + path, { method, headers });
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

test("identity.client still creates a separate auth client per call", () => {
  const first = identity.client();
  const second = identity.client();
  assert.notEqual(first, second);
});

test("transient database failures are recognized and schema bugs are not", () => {
  assert.equal(isTransientDbFailure(new DatabaseBusyError()), true);
  assert.equal(isTransientDbFailure({ code: "57014", message: "canceling statement due to statement timeout" }), true);
  assert.equal(isTransientDbFailure({ code: "42703", message: "column barn_late_fee_rules.missing does not exist" }), false);
});

test("a waiting auth read takes the next free PostgREST slot before a page read", async () => {
  const previousGate = process.env.DB_REQUEST_GATE;
  const previousLimit = process.env.DB_REQUEST_GATE_LIMIT;
  process.env.DB_REQUEST_GATE = "on";
  process.env.DB_REQUEST_GATE_LIMIT = "1";
  resetDatabaseGate();
  let releaseHold;
  const hold = new Promise((resolve) => {
    releaseHold = resolve;
  });
  const gated = databaseFetch(async () => {
    await hold;
    return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
  });
  const order = [];
  try {
    const occupying = runAsHttp(() => gated("http://db.example/rest/v1/member_horses"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const page = runAsHttp(() => gated("http://db.example/rest/v1/billing_merchants")).then(() => order.push("page"));
    const account = runAsPriorityRead(() => gated("http://db.example/rest/v1/accounts")).then(() => order.push("auth"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    releaseHold();
    await Promise.all([occupying, page, account]);
    assert.deepEqual(order, ["auth", "page"]);
  } finally {
    releaseHold?.();
    resetDatabaseGate();
    if (previousGate == null) delete process.env.DB_REQUEST_GATE;
    else process.env.DB_REQUEST_GATE = previousGate;
    if (previousLimit == null) delete process.env.DB_REQUEST_GATE_LIMIT;
    else process.env.DB_REQUEST_GATE_LIMIT = previousLimit;
  }
});

test("a busy account check is not remembered as a five-second sign-in outage", async () => {
  auth.clearAuthCooldown();
  const originalUser = identity.user;
  const originalLoad = accountStore.load;
  let loads = 0;
  identity.user = async () => ({
    data: {
      user: {
        id: ann,
        email: "ann-remain@example.test",
        email_confirmed_at: "2026-11-01T00:00:00Z",
        app_metadata: {},
        user_metadata: {},
      },
    },
    error: null,
  });
  accountStore.load = async () => {
    loads += 1;
    throw new DatabaseBusyError();
  };
  try {
    const first = await fetch(origin + "/api/workspaces", {
      headers: { Authorization: "Bearer aaa.bbb.ccc", "User-Agent": "StayblzTest/1" },
    });
    const firstBody = await first.json();
    assert.equal(first.status, 503);
    assert.match(String(firstBody.error), /Account verification is unavailable/);
    const second = await fetch(origin + "/api/workspaces", {
      headers: { Authorization: "Bearer aaa.bbb.ccc", "User-Agent": "StayblzTest/1" },
    });
    assert.equal(second.status, 503);
    assert.equal(loads, 2);
  } finally {
    identity.user = originalUser;
    accountStore.load = originalLoad;
    auth.clearAuthCooldown();
  }
});

test("late-fees, day-rates, and care-approvals answer 503 for a busy read and 500 for a schema bug", async () => {
  const originalFrom = supabase.from.bind(supabase);
  const boom = (code, message) => {
    const error = { code, message };
    const query = {
      select() { return query; },
      eq() { return query; },
      order() { return query; },
      limit() { return query; },
      maybeSingle: async () => ({ data: null, error }),
      then(resolve, reject) { return Promise.resolve({ data: null, error }).then(resolve, reject); },
    };
    return query;
  };
  try {
    supabase.from = (table) => {
      if (table === "barn_late_fee_rules" || table === "barn_day_rates" || table === "barn_care_approval_settings" || table === "barn_care_approvals") {
        return boom("57014", "canceling statement due to statement timeout");
      }
      return originalFrom(table);
    };
    for (const path of ["/api/workspace/billing/late-fees", "/api/workspace/billing/day-rates", "/api/workspace/billing/care-approvals"]) {
      const busy = await call(path);
      assert.equal(busy.status, 503, path + " " + JSON.stringify(busy.data));
    }

    supabase.from = (table) => {
      if (table === "barn_late_fee_rules" || table === "barn_day_rates" || table === "barn_care_approval_settings" || table === "barn_care_approvals") {
        throw new Error("column missing");
      }
      return originalFrom(table);
    };
    const late = await call("/api/workspace/billing/late-fees");
    assert.equal(late.status, 500);
    assert.equal(late.data.code, "late_fees_unavailable");
    const rates = await call("/api/workspace/billing/day-rates");
    assert.equal(rates.status, 500);
    assert.equal(rates.data.code, "day_rates_unavailable");
    const care = await call("/api/workspace/billing/care-approvals");
    assert.equal(care.status, 500);
    assert.equal(care.data.code, "care_approval_unavailable");
  } finally {
    supabase.from = originalFrom;
  }
});

test("horse-handoffs list does not retry a failed read", async () => {
  const original = handoffs.listSent;
  let calls = 0;
  handoffs.listSent = async () => {
    calls += 1;
    throw new DatabaseBusyError();
  };
  try {
    const listed = await call("/api/horse-handoffs", { stable: "" });
    assert.equal(listed.status, 503);
    assert.equal(listed.data.code, "handoffs_unavailable");
    assert.equal(calls, 1);
  } finally {
    handoffs.listSent = original;
  }
});

test("a previous-month trainer snapshot is served without waiting on a live rebuild", async () => {
  trainers.clearTrackTrainerCache();
  trainers.setTrackTrainersClock(new Date("2027-01-02T15:00:00Z"));
  const key = trackLookupAliases("Belmont Park")?.key ?? "belmont park";
  await db.query(
    `insert into claim_game_track_trainer_snapshots (track_key, track, matched_track, website, trainers, snapshot_month, updated_at)
     values ($1, 'Belmont Park', 'Belmont Park', 'https://www.nyra.com/belmont/', $2::jsonb, '2026-12', '2026-12-20T00:00:00Z')
     on conflict (track_key) do update set trainers = excluded.trainers, snapshot_month = excluded.snapshot_month, updated_at = excluded.updated_at`,
    [key, JSON.stringify([{ name: "Stored Trainer", phone: null, email: null, website: null, contactOnFile: false }])],
  );
  let release;
  trainers.holdTrackTrainers(new Promise((resolve) => { release = resolve; }));
  try {
    const started = Date.now();
    const listed = await call("/api/claim-game/track-trainers?track=Belmont%20Park", { stable: "" });
    assert.equal(listed.status, 200, JSON.stringify(listed.data));
    assert.equal(Date.now() - started < 1500, true);
    assert.equal(listed.data.trainers.some((row) => row.name === "Stored Trainer"), true);
    assert.equal(listed.data.stale, true);
  } finally {
    release();
    trainers.holdTrackTrainers(null);
    trainers.setTrackTrainersClock(null);
    trainers.clearTrackTrainerCache();
  }
});

test("Claim Game board and track-trainer metadata return before a held finish lookup", async () => {
  card.forgetClaimTrainerCache();
  let release;
  card.holdTrainerMeta(new Promise((resolve) => { release = resolve; }));
  try {
    const started = Date.now();
    const board = await card.enrichBoardTrainerMeta({
      entries: [{ trainer: "Todd Pletcher", trackName: "Laurel Park", horseName: "Held Horse" }],
    });
    const listed = await card.withStayblzTrainerMatches({
      track: "Laurel Park",
      matchedTrack: "Laurel Park",
      trainers: [{ name: "Todd Pletcher" }],
    });
    assert.equal(Date.now() - started < 2500, true);
    assert.equal(board.entries[0].horseName, "Held Horse");
    assert.equal(listed.trainers[0].name, "Todd Pletcher");
  } finally {
    release();
    card.holdTrainerMeta(null);
    card.forgetClaimTrainerCache();
  }
});
