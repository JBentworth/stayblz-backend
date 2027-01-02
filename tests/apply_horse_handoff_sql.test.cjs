// The horse handoff migration runner accepts only the listed apply file, or the down file,
// and checks that both handoff tables and the five handoff indexes exist after apply.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { filesFor, assertFiles, assertChecks, APPLY, ROLLBACK, INDEXES, TABLES } = require("../scripts/apply-horse-handoff-sql.cjs");

const dir = path.join(__dirname, "..", "migrations");
const rows = (tables, indexes) => [
  ...tables.map((name) => ({ detail: "table " + name })),
  ...indexes.map((name) => ({ detail: "index " + name })),
];

test("apply runs the horse handoff migration, and rollback runs the down file", () => {
  assert.deepEqual(filesFor("apply"), APPLY);
  assert.deepEqual(filesFor("rollback"), ROLLBACK);
  assert.equal(APPLY[0], "202701010005_horse_handoffs.sql");
  assert.equal(ROLLBACK[0], "202701010005_horse_handoffs.down.sql");
  assert.throws(() => filesFor("drop"), /apply or rollback/);
  assertFiles("apply", filesFor("apply").map((name) => path.join(dir, name)));
  assertFiles("rollback", filesFor("rollback").map((name) => path.join(dir, name)));
  assert.throws(() => assertFiles("apply", [path.join(dir, "202701010005_horse_handoffs.down.sql")]), /202701010005/);
});

test("schema checks require both handoff tables and the five handoff indexes after apply, and none after rollback", () => {
  assert.equal(TABLES.length, 2);
  assert.equal(INDEXES.length, 5);
  assertChecks("apply", rows(TABLES, INDEXES));
  assertChecks("rollback", []);
  assert.throws(() => assertChecks("apply", rows(TABLES, [])), /indexes/);
  assert.throws(() => assertChecks("apply", rows(["horse_handoffs"], INDEXES)), /tables/);
  assert.throws(() => assertChecks("rollback", rows(TABLES, INDEXES)), /gone/);
  assert.throws(() => assertChecks("rollback", rows([], INDEXES)), /gone/);
});

test("the horse handoff apply workflow is manual and does not run on push", () => {
  const text = fs.readFileSync(path.join(__dirname, "..", ".github/archived-workflows/apply-horse-handoff-migration.yml"), "utf8");
  assert.match(text, /workflow_dispatch/);
  assert.equal(text.includes("push:"), false);
  assert.match(text, /202701010005_horse_handoffs\.sql/);
  assert.match(text, /202701010005_horse_handoffs\.down\.sql/);
  assert.match(text, /sxeienenawvnysnrtgyd/);
});

test("the migration creates the five indexes the runner checks", () => {
  const sql = fs.readFileSync(path.join(dir, "202701010005_horse_handoffs.sql"), "utf8");
  for (const index of INDEXES) assert.match(sql, new RegExp("create index if not exists " + index + "\\b"));
});
