// The foaling recip migration runner accepts only the listed apply file, or the down file.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { filesFor, assertFiles, assertChecks, APPLY, ROLLBACK, FUNCTIONS, KEPT, COLUMNS } = require("../scripts/apply-foaling-recip-sql.cjs");

const dir = path.join(__dirname, "..", "migrations");
const rows = (names) => names.map((detail) => ({ detail }));

test("apply runs the foaling recip migration, and rollback runs the down file", () => {
  assert.deepEqual(filesFor("apply"), APPLY);
  assert.deepEqual(filesFor("rollback"), ROLLBACK);
  assert.equal(APPLY[0], "202701070001_repro_foaling_recips.sql");
  assert.equal(ROLLBACK[0], "202701070001_repro_foaling_recips.down.sql");
  assert.throws(() => filesFor("drop"), /apply or rollback/);
  assertFiles("apply", filesFor("apply").map((name) => path.join(dir, name)));
  assertFiles("rollback", filesFor("rollback").map((name) => path.join(dir, name)));
  assert.throws(() => assertFiles("apply", [path.join(dir, "202701070001_repro_foaling_recips.down.sql")]), /202701070001/);
});

test("schema checks require the recip function and columns after apply, and keep bill-through", () => {
  assert.equal(FUNCTIONS.length, 1);
  assert.equal(COLUMNS.length, 2);
  const applied = [
    ...FUNCTIONS.map((name) => "function:" + name),
    ...KEPT.map((name) => "function:" + name),
    ...COLUMNS.map((name) => "column:" + name),
  ];
  assertChecks("apply", rows(applied));
  assertChecks("rollback", rows(KEPT.map((name) => "function:" + name)));
  assert.throws(() => assertChecks("apply", rows(KEPT.map((name) => "function:" + name))), /recip check-in function/);
  assert.throws(() => assertChecks("rollback", rows(applied)), /gone/);
});

test("the foaling recip apply workflow is manual and does not run on push", () => {
  const text = fs.readFileSync(path.join(__dirname, "..", ".github/workflows/apply-foaling-recip-migration.yml"), "utf8");
  assert.match(text, /workflow_dispatch/);
  assert.equal(text.includes("push:"), false);
  assert.match(text, /202701070001_repro_foaling_recips\.sql/);
  assert.match(text, /202701070001_repro_foaling_recips\.down\.sql/);
  assert.match(text, /sxeienenawvnysnrtgyd/);
});

test("the recip migration keeps generated board-charge markers and appends the cross after them", () => {
  const sql = fs.readFileSync(path.join(dir, "202701070001_repro_foaling_recips.sql"), "utf8");
  assert.match(sql, /Foaling board — /);
  assert.match(sql, /days\)/);
  assert.match(sql, /day\)/);
  assert.match(sql, /200 - char_length\(description\)/);
});
