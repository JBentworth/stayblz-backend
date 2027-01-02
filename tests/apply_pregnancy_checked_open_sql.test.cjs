const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { filesFor, assertFiles, assertChecks, openAllowed, APPLY } = require("../scripts/apply-pregnancy-checked-open-sql.cjs");

const dir = path.join(__dirname, "..", "migrations");

test("apply runs the pregnancy checked open migration", () => {
  assert.deepEqual(filesFor("apply"), APPLY);
  assert.equal(APPLY[0], "202701080004_pregnancy_checked_open.sql");
  assert.throws(() => filesFor("rollback"), /apply/);
  assertFiles("apply", filesFor("apply").map((name) => path.join(dir, name)));
});

test("schema checks require open after apply", () => {
  assertChecks([{ detail: "CHECK (status = ANY (ARRAY['in_foal'::text, 'foal_watch'::text, 'foaled'::text, 'lost'::text, 'open'::text]))" }]);
  assert.throws(() => assertChecks([{ detail: "CHECK (status = ANY (ARRAY['in_foal'::text, 'foal_watch'::text, 'foaled'::text, 'lost'::text]))" }]), /open/);
});

test("already-allowed open status skips a second apply", () => {
  const allowed = [{ detail: "CHECK (status = ANY (ARRAY['in_foal'::text, 'foal_watch'::text, 'foaled'::text, 'lost'::text, 'open'::text]))" }];
  assert.equal(openAllowed(allowed), true);
  assert.equal(openAllowed([{ detail: "CHECK (status = ANY (ARRAY['in_foal'::text]))" }]), false);
});

test("the checked open migration workflow runs on the migration paths and stays manual too", () => {
  const text = fs.readFileSync(path.join(__dirname, "..", ".github/archived-workflows/apply-pregnancy-checked-open-migration.yml"), "utf8");
  assert.match(text, /workflow_dispatch/);
  assert.match(text, /push:/);
  assert.match(text, /migrations\/202701080004_pregnancy_checked_open\.sql/);
  assert.match(text, /migrations\/202701080004_pregnancy_checked_open\.apply/);
  assert.match(text, /sxeienenawvnysnrtgyd/);
  assert.match(text, /df -h \/ \/tmp "\$HOME"/);
  assert.match(text, /\$HOST:\$REMOTE_TGZ/);
  assert.match(text, /archive="\$HOME\/stayblz-pregnancy-checked-open-sql-/);
  assert.equal(text.includes("/tmp/stayblz-pregnancy-checked-open-sql-"), false);
  assert.match(text, /Actions DATABASE_URL: EMPTY/);
  assert.equal(text.includes("echo \"$DATABASE_URL\""), false);
  assert.equal(text.includes("echo $DATABASE_URL"), false);
  assert.equal(text.includes("rm -rf /tmp"), false);
  assert.equal(fs.existsSync(path.join(dir, "202701080004_pregnancy_checked_open.down.sql")), true);
});
