// The SB-079 indexes migration runner accepts only the listed apply file, or the down file.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { filesFor, assertFiles, assertChecks, APPLY, ROLLBACK, INDEXES, KEPT_INDEXES } = require("../scripts/apply-sb079-indexes-sql.cjs");

const dir = path.join(__dirname, "..", "migrations");

test("apply runs the SB-079 indexes migration, and rollback runs the down file", () => {
  assert.deepEqual(filesFor("apply"), APPLY);
  assert.deepEqual(filesFor("rollback"), ROLLBACK);
  assert.equal(APPLY[0], "202701010004_sb079_billing_clients_indexes.sql");
  assert.equal(ROLLBACK[0], "202701010004_sb079_billing_clients_indexes.down.sql");
  assert.throws(() => filesFor("drop"), /apply or rollback/);
  assertFiles("apply", filesFor("apply").map((name) => path.join(dir, name)));
  assertFiles("rollback", filesFor("rollback").map((name) => path.join(dir, name)));
  assert.throws(() => assertFiles("apply", [path.join(dir, "202701010004_sb079_billing_clients_indexes.down.sql")]), /202701010004/);
});

test("index checks require the five SB-079 indexes after apply and none after rollback", () => {
  const kept = KEPT_INDEXES.map((detail) => ({ detail }));
  const all = [...INDEXES, ...KEPT_INDEXES].map((detail) => ({ detail }));
  assertChecks("apply", all);
  assertChecks("rollback", kept);
  assert.throws(() => assertChecks("apply", kept), /SB-079 indexes/);
  assert.throws(() => assertChecks("rollback", all), /gone/);
  assert.throws(() => assertChecks("apply", INDEXES.map((detail) => ({ detail }))), /earlier index/);
});

test("the SB-079 indexes apply workflow is manual and does not run on push", () => {
  const text = fs.readFileSync(path.join(__dirname, "..", ".github/archived-workflows/apply-sb079-indexes-migration.yml"), "utf8");
  assert.match(text, /workflow_dispatch/);
  assert.equal(text.includes("push:"), false);
  assert.match(text, /202701010004_sb079_billing_clients_indexes\.sql/);
  assert.match(text, /202701010004_sb079_billing_clients_indexes\.down\.sql/);
  assert.match(text, /sxeienenawvnysnrtgyd/);
});
