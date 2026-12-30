const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { filesFor, assertFiles, assertChecks, APPLY } = require("../scripts/apply-care-record-paper-kinds-sql.cjs");

const dir = path.join(__dirname, "..", "migrations");

test("apply runs the care record paper kinds migration", () => {
  assert.deepEqual(filesFor("apply"), APPLY);
  assert.equal(APPLY[0], "202701080003_care_record_paper_kinds.sql");
  assert.throws(() => filesFor("rollback"), /apply/);
  assertFiles("apply", filesFor("apply").map((name) => path.join(dir, name)));
});

test("schema checks require the paper kinds after apply", () => {
  assertChecks([{ detail: "CHECK (kind = ANY (ARRAY['exam'::text, 'registration'::text, 'bill_of_sale'::text, 'other'::text]))" }]);
  assert.throws(() => assertChecks([{ detail: "CHECK (kind = ANY (ARRAY['exam'::text]))" }]), /registration/);
});

test("the paper kinds migration workflow is manual and does not run on push", () => {
  const text = fs.readFileSync(path.join(__dirname, "..", ".github/workflows/apply-care-record-paper-kinds-migration.yml"), "utf8");
  assert.match(text, /workflow_dispatch/);
  assert.equal(text.includes("push:"), false);
  assert.match(text, /sxeienenawvnysnrtgyd/);
  assert.equal(text.includes("echo \"$DATABASE_URL\""), false);
  assert.equal(text.includes("echo $DATABASE_URL"), false);
});
