// The collections autopilot email runner accepts only the apply file, or the down file.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { filesFor, assertFiles, assertChecks, APPLY, ROLLBACK } = require("../scripts/apply-collections-autopilot-email-sql.cjs");

const dir = path.join(__dirname, "..", "migrations");

test("apply runs the autopilot email SQL, and rollback runs the down file", () => {
  assert.deepEqual(filesFor("apply"), APPLY);
  assert.deepEqual(filesFor("rollback"), ROLLBACK);
  assert.equal(APPLY[0], "202701070001_collections_autopilot_email.sql");
  assert.equal(ROLLBACK[0], "202701070001_collections_autopilot_email.down.sql");
  assert.throws(() => filesFor("drop"), /apply or rollback/);
  assertFiles("apply", filesFor("apply").map((name) => path.join(dir, name)));
  assertFiles("rollback", filesFor("rollback").map((name) => path.join(dir, name)));
  assert.throws(() => assertFiles("apply", filesFor("rollback").map((name) => path.join(dir, name))), /202701070001/);
});

test("schema checks require the opt-in columns and claim table after apply, and neither after rollback", () => {
  const columns = ["email_opt_in", "email_opt_in_at", "email_opt_in_by"].map((name) => ({
    item: "column",
    detail: "billing_collection_settings." + name,
  }));
  const tables = [{ item: "table", detail: "billing_collection_autopilot_claims" }];
  assertChecks("apply", [...columns, ...tables]);
  assertChecks("rollback", []);
  assert.throws(() => assertChecks("apply", columns), /claim table/);
  assert.throws(() => assertChecks("rollback", [...columns, ...tables]), /gone/);
});

test("the autopilot email migration reloads the PostgREST schema cache", () => {
  const up = fs.readFileSync(path.join(dir, "202701070001_collections_autopilot_email.sql"), "utf8");
  const down = fs.readFileSync(path.join(dir, "202701070001_collections_autopilot_email.down.sql"), "utf8");
  assert.match(up, /notify pgrst, 'reload schema'/);
  assert.match(down, /notify pgrst, 'reload schema'/);
  assert.match(up, /billing_collection_autopilot_claims/);
});

test("the autopilot email apply workflow is manual and does not run on push", () => {
  const text = fs.readFileSync(path.join(__dirname, "..", ".github/workflows/apply-collections-autopilot-email-migration.yml"), "utf8");
  assert.match(text, /workflow_dispatch/);
  assert.equal(text.includes("push:"), false);
  assert.match(text, /202701070001_collections_autopilot_email\.sql/);
  assert.match(text, /202701070001_collections_autopilot_email\.down\.sql/);
  assert.match(text, /sxeienenawvnysnrtgyd/);
  assert.match(text, /Apply collections autopilot email migration/);
});
