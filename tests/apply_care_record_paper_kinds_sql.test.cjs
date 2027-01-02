const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { filesFor, assertFiles, assertChecks, kindsAllowed, APPLY } = require("../scripts/apply-care-record-paper-kinds-sql.cjs");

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

test("already-allowed paper kinds skip a second apply", () => {
  const allowed = [{ detail: "CHECK (kind = ANY (ARRAY['exam'::text, 'registration'::text, 'bill_of_sale'::text, 'other'::text]))" }];
  assert.equal(kindsAllowed(allowed), true);
  assert.equal(kindsAllowed([{ detail: "CHECK (kind = ANY (ARRAY['exam'::text]))" }]), false);
});

test("the paper kinds migration workflow runs on the migration paths and stays manual too", () => {
  const text = fs.readFileSync(path.join(__dirname, "..", ".github/archived-workflows/apply-care-record-paper-kinds-migration.yml"), "utf8");
  assert.match(text, /workflow_dispatch/);
  assert.match(text, /push:/);
  assert.match(text, /migrations\/202701080003_care_record_paper_kinds\.sql/);
  assert.match(text, /migrations\/202701080003_care_record_paper_kinds\.apply/);
  assert.match(text, /sxeienenawvnysnrtgyd/);
  assert.match(text, /df -h \/ \/tmp "\$HOME"/);
  assert.match(text, /\$HOST:\$REMOTE_TGZ/);
  assert.match(text, /archive="\$HOME\/stayblz-care-record-paper-kinds-sql-/);
  assert.equal(text.includes("/tmp/stayblz-care-record-paper-kinds-sql-"), false);
  assert.match(text, /Actions DATABASE_URL: EMPTY/);
  assert.equal(text.includes("echo \"$DATABASE_URL\""), false);
  assert.equal(text.includes("echo $DATABASE_URL"), false);
  assert.equal(text.includes("rm -rf /tmp"), false);
  assert.equal(fs.existsSync(path.join(dir, "202701080003_care_record_paper_kinds.down.sql")), true);
});
