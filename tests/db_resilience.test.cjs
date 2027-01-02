const { test, describe } = require("node:test");
const assert = require("node:assert/strict");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "false";

const { databaseFetch, resetDatabaseGate, withDatabaseDeadline, DatabaseBusyError } = require("../dist/lib/dbGate");
const { statusResponse, probeTimedOut } = require("../dist/lib/apiStatus");
const auth = require("../dist/middleware/auth");
const { identity } = require("../dist/lib/identity");

function restoreGate(previousGate, previousLimit) {
  if (previousGate === undefined) delete process.env.DB_REQUEST_GATE;
  else process.env.DB_REQUEST_GATE = previousGate;
  if (previousLimit === undefined) delete process.env.DB_REQUEST_GATE_LIMIT;
  else process.env.DB_REQUEST_GATE_LIMIT = previousLimit;
  resetDatabaseGate();
}

test("status is not ok when the database is down, slow, or recent requests are failing", () => {
  assert.deepEqual(statusResponse("down"), { httpStatus: 503, ok: false, status: "degraded" });
  assert.deepEqual(statusResponse("slow"), { httpStatus: 200, ok: false, status: "degraded" });
  assert.deepEqual(statusResponse("ok"), { httpStatus: 200, ok: true, status: "ok" });
  assert.deepEqual(statusResponse("ok", { errorPercent: 5, slowMs: 100 }), { httpStatus: 200, ok: false, status: "degraded" });
  assert.deepEqual(statusResponse("ok", { errorPercent: 0, slowMs: 5000 }), { httpStatus: 200, ok: false, status: "degraded" });
  assert.deepEqual(statusResponse("ok", { errorPercent: 4.9, slowMs: 4999 }), { httpStatus: 200, ok: true, status: "ok" });
  assert.equal(statusResponse("ok", { errorPercent: 0, slowMs: 10 }, { raceBriefing: { state: "failing" } }).ok, false);
  assert.equal(statusResponse("ok", { errorPercent: 0, slowMs: 10 }, { aiProvider: { state: "payment_required" } }).status, "degraded");
  assert.equal(probeTimedOut({ message: "TimeoutError: The operation was aborted due to timeout" }, 0), true);
  assert.equal(probeTimedOut({ message: "column does not exist" }, 400), false);
});

describe("database gate", { concurrency: 1 }, () => {
test("in-flight database calls are capped unless the gate is exactly off", async () => {
  const previousGate = process.env.DB_REQUEST_GATE;
  const previousLimit = process.env.DB_REQUEST_GATE_LIMIT;
  try {
    delete process.env.DB_REQUEST_GATE;
    delete process.env.DB_REQUEST_GATE_LIMIT;
    resetDatabaseGate();
    let inflight = 0;
    let max = 0;
    const capped = databaseFetch(async () => {
      inflight += 1;
      max = Math.max(max, inflight);
      await new Promise((resolve) => setTimeout(resolve, 20));
      inflight -= 1;
      return new Response("ok", { status: 200 });
    });
    await Promise.all(Array.from({ length: 20 }, () => capped("http://db.example/rest")));
    assert.equal(max <= 16, true);
    assert.ok(max > 1);

    process.env.DB_REQUEST_GATE = "off";
    resetDatabaseGate();
    let open = 0;
    let openMax = 0;
    const openFetch = databaseFetch(async () => {
      open += 1;
      openMax = Math.max(openMax, open);
      await new Promise((resolve) => setTimeout(resolve, 15));
      open -= 1;
      return new Response("ok", { status: 200 });
    });
    await Promise.all(Array.from({ length: 8 }, () => openFetch("http://db.example/rest")));
    assert.equal(openMax, 8);
  } finally {
    restoreGate(previousGate, previousLimit);
  }
});

test("sign-in checks do not take a PostgREST pool slot", async () => {
  const previousGate = process.env.DB_REQUEST_GATE;
  const previousLimit = process.env.DB_REQUEST_GATE_LIMIT;
  try {
    process.env.DB_REQUEST_GATE = "on";
    process.env.DB_REQUEST_GATE_LIMIT = "1";
    resetDatabaseGate();
    let releaseFirst;
    const held = databaseFetch((input) => {
      const url = String(input);
      if (url.includes("/auth/v1/")) return Promise.resolve(new Response("ok", { status: 200 }));
      return new Promise((resolve) => {
        releaseFirst = () => resolve(new Response("ok", { status: 200 }));
      });
    });
    const first = held("http://db.example/rest/v1/accounts");
    await new Promise((resolve) => setTimeout(resolve, 30));
    const started = Date.now();
    const auth = await held("http://db.example/auth/v1/user");
    assert.equal(auth.status, 200);
    assert.ok(Date.now() - started < 500, "auth waited behind the database cap");
    releaseFirst();
    assert.equal((await first).status, 200);
  } finally {
    restoreGate(previousGate, previousLimit);
  }
});

test("background database calls keep headroom for live requests", async () => {
  const previousGate = process.env.DB_REQUEST_GATE;
  const previousLimit = process.env.DB_REQUEST_GATE_LIMIT;
  const previousEnv = process.env.NODE_ENV;
  const { runAsBackground } = require("../dist/lib/dbGate");
  try {
    process.env.NODE_ENV = "production";
    process.env.DB_REQUEST_GATE = "on";
    process.env.DB_REQUEST_GATE_LIMIT = "16";
    resetDatabaseGate();
    let inflight = 0;
    let max = 0;
    const capped = databaseFetch(async () => {
      inflight += 1;
      max = Math.max(max, inflight);
      await new Promise((resolve) => setTimeout(resolve, 30));
      inflight -= 1;
      return new Response("ok", { status: 200 });
    });
    await runAsBackground(() => Promise.all(Array.from({ length: 10 }, () => capped("http://db.example/rest"))));
    assert.equal(max <= 4, true, `background inflight ${max}`);
    assert.ok(max >= 1);
  } finally {
    process.env.NODE_ENV = previousEnv;
    restoreGate(previousGate, previousLimit);
  }
});

test("a full database cap fails in about 2 seconds, and a slow 503 is not tried again", async () => {
  const previousGate = process.env.DB_REQUEST_GATE;
  const previousLimit = process.env.DB_REQUEST_GATE_LIMIT;
  try {
    process.env.DB_REQUEST_GATE = "on";
    process.env.DB_REQUEST_GATE_LIMIT = "1";
    resetDatabaseGate();
    let releaseFirst;
    const held = databaseFetch(() => new Promise((resolve) => {
      releaseFirst = () => resolve(new Response("ok", { status: 200 }));
    }));
    const first = held("http://db.example/rest");
    await new Promise((resolve) => setTimeout(resolve, 30));
    const started = Date.now();
    await assert.rejects(() => held("http://db.example/rest"), (error) => error instanceof DatabaseBusyError);
    const waited = Date.now() - started;
    assert.ok(waited >= 1_500 && waited < 4_000, `waited ${waited}ms`);
    releaseFirst();
    assert.equal((await first).status, 200);

    resetDatabaseGate();
    process.env.DB_REQUEST_GATE_LIMIT = "4";
    let slowGets = 0;
    const slow = databaseFetch(async () => {
      slowGets += 1;
      await new Promise((resolve) => setTimeout(resolve, 2_100));
      return new Response("busy", { status: 503 });
    });
    assert.equal((await slow("http://db.example/rest")).status, 503);
    assert.equal(slowGets, 1);

    let fastGets = 0;
    const fast = databaseFetch(async () => {
      fastGets += 1;
      return new Response(fastGets === 1 ? "busy" : "ok", { status: fastGets === 1 ? 503 : 200 });
    });
    assert.equal((await fast("http://db.example/rest")).status, 200);
    assert.equal(fastGets, 2);
  } finally {
    restoreGate(previousGate, previousLimit);
  }
});

test("a sign-in timeout is not asked again for a few seconds", async () => {
  const original = identity.user;
  const req = { headers: { authorization: "Bearer aaa.bbb.ccc" } };
  let calls = 0;
  identity.user = async () => {
    calls += 1;
    const error = new Error("The operation was aborted due to timeout");
    error.name = "TimeoutError";
    throw error;
  };
  auth.clearAuthCooldown();
  try {
    const first = await auth.checkSession(req, true);
    const second = await auth.checkSession(req, true);
    assert.equal(first.ok, false);
    assert.equal(first.status, 503);
    assert.equal(second.status, 503);
    assert.equal(calls, 1);
  } finally {
    identity.user = original;
    auth.clearAuthCooldown();
  }
});

test("a database read inside a short deadline aborts before the 15 second cap", async () => {
  const previousGate = process.env.DB_REQUEST_GATE;
  process.env.DB_REQUEST_GATE = "off";
  resetDatabaseGate();
  try {
    const hanging = databaseFetch((_input, init) => new Promise((_resolve, reject) => {
      const fail = () => {
        const error = new Error("The operation was aborted due to timeout");
        error.name = "TimeoutError";
        reject(error);
      };
      if (init?.signal?.aborted) fail();
      else init?.signal?.addEventListener("abort", fail, { once: true });
    }));
    const keep = setTimeout(() => {}, 5_000);
    const started = Date.now();
    try {
      await assert.rejects(() => withDatabaseDeadline(200, () => hanging("http://db.example/rest")));
    } finally {
      clearTimeout(keep);
    }
    const waited = Date.now() - started;
    assert.ok(waited < 2_000, `waited ${waited}ms`);
  } finally {
    restoreGate(previousGate, process.env.DB_REQUEST_GATE_LIMIT);
  }
});
});
