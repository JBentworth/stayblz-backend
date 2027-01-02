const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { filesFor, assertFiles, assertChecks, APPLY, ROLLBACK } = require("../scripts/apply-barn-purse-sql.cjs");

const dir = path.join(__dirname, "..", "migrations");

test("apply runs the purse migrations in order, and rollback runs the down files in reverse", () => {
  assert.deepEqual(filesFor("apply"), APPLY);
  assert.deepEqual(filesFor("rollback"), ROLLBACK);
  assert.equal(APPLY[0], "202701080005_barn_purse_ledger.sql");
  assert.equal(APPLY[1], "202701080006_barn_purse_credits.sql");
  assert.equal(ROLLBACK[0], "202701080006_barn_purse_credits.down.sql");
  assert.throws(() => filesFor("drop"), /apply or rollback/);
  assertFiles("apply", filesFor("apply").map((name) => path.join(dir, name)));
  assertFiles("rollback", filesFor("rollback").map((name) => path.join(dir, name)));
});

test("schema checks require the purse tables and credit column after apply", () => {
  assertChecks("apply", [{ table_name: "barn_purse_settings" }, { table_name: "barn_purse_starts" }], [{ column_name: "credited_charge_ids" }]);
  assert.throws(() => assertChecks("apply", [{ table_name: "barn_purse_starts" }], [{ column_name: "credited_charge_ids" }]), /purse ledger tables/);
  assert.throws(() => assertChecks("apply", [{ table_name: "barn_purse_settings" }, { table_name: "barn_purse_starts" }], []), /credited_charge_ids/);
  assertChecks("rollback", [], []);
});

test("the purse migration workflow runs on the migration paths and stays manual too", () => {
  const text = fs.readFileSync(path.join(__dirname, "..", ".github/archived-workflows/apply-barn-purse-migrations.yml"), "utf8");
  assert.match(text, /workflow_dispatch/);
  assert.match(text, /push:/);
  assert.match(text, /migrations\/202701080005_barn_purse_ledger\.sql/);
  assert.match(text, /migrations\/202701080006_barn_purse_credits\.sql/);
  assert.match(text, /migrations\/202701080006_barn_purse_credits\.apply/);
  assert.match(text, /sxeienenawvnysnrtgyd/);
  assert.match(text, /df -h \/ \/tmp "\$HOME"/);
  assert.match(text, /\$HOST:\$REMOTE_TGZ/);
  assert.match(text, /archive="\$HOME\/stayblz-barn-purse-sql-/);
  assert.equal(text.includes("/tmp/stayblz-barn-purse-sql-"), false);
  assert.match(text, /Actions DATABASE_URL: EMPTY/);
  assert.equal(text.includes("echo \"$DATABASE_URL\""), false);
  assert.equal(text.includes("echo $DATABASE_URL"), false);
  assert.equal(fs.existsSync(path.join(dir, "202701080005_barn_purse_ledger.down.sql")), true);
  assert.equal(fs.existsSync(path.join(dir, "202701080006_barn_purse_credits.down.sql")), true);
});
