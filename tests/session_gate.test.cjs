// Session account reads must not fail just because the PostgREST queue is full.
const { test } = require("node:test");
const assert = require("node:assert/strict");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";

const { databaseFetch, resetDatabaseGate, runAsHttp, runAsSessionRead, DatabaseBusyError } = require("../dist/lib/dbGate");

test("a session account read is not rejected when the database gate is full", async () => {
  const previousGate = process.env.DB_REQUEST_GATE;
  const previousLimit = process.env.DB_REQUEST_GATE_LIMIT;
  process.env.DB_REQUEST_GATE = "on";
  process.env.DB_REQUEST_GATE_LIMIT = "1";
  resetDatabaseGate();
  let releaseFirst;
  const held = databaseFetch(() => new Promise((resolve) => {
    releaseFirst = () => resolve(new Response("ok", { status: 200 }));
  }));
  try {
    const first = runAsHttp(() => held("http://db.example/rest/v1/member_horses"));
    await new Promise((resolve) => setTimeout(resolve, 30));
    const session = runAsSessionRead(() => databaseFetch(async () => new Response("account", { status: 200 }))("http://db.example/rest/v1/accounts"));
    const answered = await Promise.race([
      session,
      new Promise((_, reject) => setTimeout(() => reject(new Error("session read waited on the fail-fast gate")), 400)),
    ]);
    assert.equal(answered.status, 200);
    releaseFirst();
    assert.equal((await first).status, 200);
  } finally {
    releaseFirst?.();
    resetDatabaseGate();
    if (previousGate === undefined) delete process.env.DB_REQUEST_GATE;
    else process.env.DB_REQUEST_GATE = previousGate;
    if (previousLimit === undefined) delete process.env.DB_REQUEST_GATE_LIMIT;
    else process.env.DB_REQUEST_GATE_LIMIT = previousLimit;
  }
});

test("a normal read still fails fast when the database gate stays full", async () => {
  const previousGate = process.env.DB_REQUEST_GATE;
  const previousLimit = process.env.DB_REQUEST_GATE_LIMIT;
  process.env.DB_REQUEST_GATE = "on";
  process.env.DB_REQUEST_GATE_LIMIT = "1";
  resetDatabaseGate();
  let releaseFirst;
  const held = databaseFetch(() => new Promise((resolve) => {
    releaseFirst = () => resolve(new Response("ok", { status: 200 }));
  }));
  try {
    const first = held("http://db.example/rest/v1/member_horses");
    await new Promise((resolve) => setTimeout(resolve, 30));
    await assert.rejects(() => held("http://db.example/rest/v1/billing_merchants"), (error) => error instanceof DatabaseBusyError);
    releaseFirst();
    assert.equal((await first).status, 200);
  } finally {
    releaseFirst?.();
    resetDatabaseGate();
    if (previousGate === undefined) delete process.env.DB_REQUEST_GATE;
    else process.env.DB_REQUEST_GATE = previousGate;
    if (previousLimit === undefined) delete process.env.DB_REQUEST_GATE_LIMIT;
    else process.env.DB_REQUEST_GATE_LIMIT = previousLimit;
  }
});
