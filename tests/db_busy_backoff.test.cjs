const { test } = require("node:test");
const assert = require("node:assert/strict");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";

const { DatabaseBusyError } = require("../dist/lib/dbGate");
const { isDatabaseBusy, withBusyBackoff, busyBackoffMs } = require("../dist/lib/dbBusy");
const formFav = require("../dist/lib/formFav");

test("database busy and timeout errors are recognized", () => {
  assert.equal(isDatabaseBusy(new DatabaseBusyError()), true);
  const timeout = new Error("The operation was aborted due to timeout");
  timeout.name = "TimeoutError";
  assert.equal(isDatabaseBusy(timeout), true);
  assert.equal(isDatabaseBusy({ message: "database_busy" }), true);
  assert.equal(isDatabaseBusy(new Error("column missing")), false);
  const wait = busyBackoffMs(0, 400);
  assert.ok(wait >= 200 && wait <= 400);
});

test("withBusyBackoff waits once on database_busy and then bails out", async () => {
  let calls = 0;
  const started = Date.now();
  await assert.rejects(
    () =>
      withBusyBackoff(async () => {
        calls += 1;
        throw new DatabaseBusyError();
      }, 2),
    (error) => error instanceof DatabaseBusyError,
  );
  assert.equal(calls, 2);
  assert.ok(Date.now() - started >= 150, "the retry waited instead of hammering the pool");
});

test("a saved FormFav copy lookup backs off on database_busy instead of retrying immediately", async () => {
  let calls = 0;
  formFav.setFormFavSavedLookup(async () => {
    calls += 1;
    throw new DatabaseBusyError();
  });
  try {
    const started = Date.now();
    await assert.rejects(() => formFav.savedCopyLookup("https://api.formfav.com/v1/form/meetings?date=2026-12-26"));
    assert.equal(calls, 2);
    assert.ok(Date.now() - started >= 150, "saved copy lookup waited before the second try");
  } finally {
    formFav.setFormFavSavedLookup(null);
  }
});
