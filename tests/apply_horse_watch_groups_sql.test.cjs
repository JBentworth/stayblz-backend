const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { filesFor, assertFiles, assertChecks, APPLY, ROLLBACK, INDEXES, TABLES } = require("../scripts/apply-horse-watch-groups-sql.cjs");

const dir = path.join(__dirname, "..", "migrations");
const rows = (tables, indexes) => [
  ...tables.map((name) => ({ detail: "table " + name })),
  ...indexes.map((name) => ({ detail: "index " + name })),
];

test("apply runs the horse watch groups migration, and rollback runs the down file", () => {
  assert.deepEqual(filesFor("apply"), APPLY);
  assert.deepEqual(filesFor("rollback"), ROLLBACK);
  assert.equal(APPLY[0], "202701090001_horse_watch_groups.sql");
  assertFiles("apply", filesFor("apply").map((name) => path.join(dir, name)));
  assertFiles("rollback", filesFor("rollback").map((name) => path.join(dir, name)));
});

test("schema checks require the watch group tables and indexes after apply", () => {
  assert.equal(TABLES.length, 6);
  assert.equal(INDEXES.length, 7);
  assertChecks("apply", rows(TABLES, INDEXES));
  assertChecks("rollback", []);
});

test("the horse watch groups apply workflow is manual and does not run on push", () => {
  const text = fs.readFileSync(path.join(__dirname, "..", ".github/archived-workflows/apply-horse-watch-groups-migration.yml"), "utf8");
  assert.match(text, /workflow_dispatch/);
  assert.equal(text.includes("push:"), false);
  assert.match(text, /202701090001_horse_watch_groups\.sql/);
  assert.match(text, /df -h \/ \/tmp "\$HOME"/);
  assert.match(text, /\$HOST:\$REMOTE_TGZ/);
  assert.match(text, /archive="\$HOME\/stayblz-horse-watch-groups-sql-/);
  assert.match(text, /mktemp -d "\$HOME\/stayblz-horse-watch-groups-sql\.XXXXXX"/);
  assert.match(text, /rm -rf "\$work"/);
  assert.match(text, /rm -f "\$archive"/);
  assert.equal(text.includes("/tmp/stayblz-horse-watch-groups-sql-"), false);
  assert.equal(text.includes("rm -rf /tmp"), false);
});
