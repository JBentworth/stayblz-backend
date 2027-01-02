// The global-assistant migration runner accepts only the listed apply file, or the down file.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { filesFor, assertFiles, assertChecks, APPLY, ROLLBACK } = require("../scripts/apply-global-assistant-sql.cjs");

const dir = path.join(__dirname, "..", "migrations");

test("apply runs the global assistant migration, and rollback runs the down file", () => {
  assert.deepEqual(filesFor("apply"), APPLY);
  assert.deepEqual(filesFor("rollback"), ROLLBACK);
  assert.equal(APPLY[0], "202612300005_global_assistant.sql");
  assert.equal(ROLLBACK[0], "202612300005_global_assistant.down.sql");
  assert.throws(() => filesFor("drop"), /apply or rollback/);
  assertFiles("apply", filesFor("apply").map((name) => path.join(dir, name)));
  assertFiles("rollback", filesFor("rollback").map((name) => path.join(dir, name)));
  assert.throws(() => assertFiles("apply", filesFor("rollback").map((name) => path.join(dir, name))), /202612300005/);
});

test("schema checks require the global assistant tables after apply and none after rollback", () => {
  const tables = [
    "global_assistant_feedback",
    "global_assistant_knowledge",
    "global_assistant_messages",
    "global_assistant_reminders",
    "global_assistant_threads",
  ].map((table_name) => ({ table_name }));
  assertChecks("apply", tables);
  assertChecks("rollback", []);
  assert.throws(() => assertChecks("apply", []), /global assistant tables/);
  assert.throws(() => assertChecks("rollback", tables), /gone/);
});

test("the global assistant apply workflow is manual and does not run on push", () => {
  const text = fs.readFileSync(path.join(__dirname, "..", ".github/archived-workflows/apply-global-assistant-migration.yml"), "utf8");
  assert.match(text, /workflow_dispatch/);
  assert.equal(text.includes("push:"), false);
  assert.match(text, /202612300005_global_assistant\.sql/);
  assert.match(text, /202612300005_global_assistant\.down\.sql/);
});
