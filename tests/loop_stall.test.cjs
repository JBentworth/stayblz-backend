// Background jobs wait while requests are open, and a large snapshot parse can leave the API thread.
const { test } = require("node:test");
const assert = require("node:assert/strict");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";

const { waitWhileRequestsRun, markHttpRequest, liveHttpCount } = require("../dist/lib/dbGate");

test("background work waits while a live request is still open", async () => {
  let finish;
  const res = {
    on(event, handler) {
      if (event === "finish") finish = handler;
    },
  };
  markHttpRequest({}, res, () => undefined);
  assert.equal(liveHttpCount(), 1);
  const started = Date.now();
  const waiting = waitWhileRequestsRun(400);
  setTimeout(() => finish(), 80);
  await waiting;
  assert.ok(Date.now() - started >= 60, "wait ended before the request finished");
  assert.equal(liveHttpCount(), 0);
});

test("background work does not wait when no request is open", async () => {
  const started = Date.now();
  await waitWhileRequestsRun(400);
  assert.ok(Date.now() - started < 200);
});
