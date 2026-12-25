// The reproduction migration runner accepts only the listed apply file, or the down file.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { filesFor, assertFiles, assertChecks, APPLY, ROLLBACK } = require("../scripts/apply-reproduction-sql.cjs");

const dir = path.join(__dirname, "..", "migrations");

test("apply runs the reproduction migration, and rollback runs the down file", () => {
  assert.deepEqual(filesFor("apply"), APPLY);
  assert.deepEqual(filesFor("rollback"), ROLLBACK);
  assert.equal(APPLY[0], "202612310001_reproduction.sql");
  assert.equal(ROLLBACK[0], "202612310001_reproduction.down.sql");
  assert.throws(() => filesFor("drop"), /apply or rollback/);
  assertFiles("apply", filesFor("apply").map((name) => path.join(dir, name)));
  assertFiles("rollback", filesFor("rollback").map((name) => path.join(dir, name)));
  assert.throws(() => assertFiles("apply", filesFor("rollback").map((name) => path.join(dir, name))), /202612310001/);
});

test("schema checks require the reproduction tables after apply and none after rollback", () => {
  const tables = [
    "repro_client_shares",
    "repro_cycles",
    "repro_embryo_transfers",
    "repro_foal_watch_logs",
    "repro_foaling_records",
    "repro_frozen_embryos",
    "repro_mare_checks",
    "repro_mares",
    "repro_pregnancies",
    "repro_reminders",
    "repro_ultrasound_media",
  ].map((table_name) => ({ table_name }));
  assertChecks("apply", tables);
  assertChecks("rollback", []);
  assert.throws(() => assertChecks("apply", []), /reproduction tables/);
  assert.throws(() => assertChecks("rollback", tables), /gone/);
});

test("the reproduction apply workflow is manual and does not run on push", () => {
  const text = fs.readFileSync(path.join(__dirname, "..", ".github/workflows/apply-reproduction-migrations.yml"), "utf8");
  assert.match(text, /workflow_dispatch/);
  assert.equal(text.includes("push:"), false);
  assert.match(text, /202612310001_reproduction\.sql/);
  assert.match(text, /202612310001_reproduction\.down\.sql/);
});
