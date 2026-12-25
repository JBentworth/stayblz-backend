// The Challenge-migration runner accepts only the listed apply files, or the down files in reverse.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { filesFor, assertFiles, assertChecks, APPLY, ROLLBACK, TABLES } = require("../scripts/apply-challenge-sql.cjs");

const dir = path.join(__dirname, "..", "migrations");

test("apply runs the Challenge migrations in order, and rollback runs the down files in reverse", () => {
  assert.deepEqual(filesFor("apply"), APPLY);
  assert.deepEqual(filesFor("rollback"), ROLLBACK);
  assert.equal(APPLY[0], "202612300001_supreme_q_challenge.sql");
  assert.equal(APPLY[1], "202612300002_supreme_q_challenge_payments.sql");
  assert.equal(APPLY[2], "202612300003_challenge_ownership_compliance.sql");
  assert.equal(APPLY[3], "202612300004_challenge_esign_w9.sql");
  assert.equal(APPLY[4], "202612300005_challenge_breeds.sql");
  assert.equal(APPLY[5], "202612300006_challenge_waves_swaps_activity.sql");
  assert.equal(ROLLBACK[0], "202612300006_challenge_waves_swaps_activity.down.sql");
  assert.equal(ROLLBACK[1], "202612300005_challenge_breeds.down.sql");
  assert.equal(ROLLBACK[2], "202612300004_challenge_esign_w9.down.sql");
  assert.equal(ROLLBACK[3], "202612300003_challenge_ownership_compliance.down.sql");
  assert.equal(ROLLBACK[4], "202612300002_supreme_q_challenge_payments.down.sql");
  assert.equal(ROLLBACK[5], "202612300001_supreme_q_challenge.down.sql");
  assert.throws(() => filesFor("drop"), /apply or rollback/);
  assertFiles("apply", filesFor("apply").map((name) => path.join(dir, name)));
  assertFiles("rollback", filesFor("rollback").map((name) => path.join(dir, name)));
  assert.throws(() => assertFiles("apply", filesFor("rollback").map((name) => path.join(dir, name))), /001/);
});

test("schema checks require the Challenge tables after apply and none after rollback", () => {
  const tables = TABLES.map((table_name) => ({ table_name }));
  assertChecks("apply", tables);
  assertChecks("rollback", []);
  assert.throws(() => assertChecks("apply", []), /Challenge tables/);
  assert.throws(() => assertChecks("rollback", tables), /gone/);
});

test("the Challenge apply workflow is manual and does not run on push", () => {
  const text = fs.readFileSync(path.join(__dirname, "..", ".github/workflows/apply-challenge-migrations.yml"), "utf8");
  assert.match(text, /name: Apply Challenge migrations/);
  assert.match(text, /workflow_dispatch/);
  assert.equal(text.includes("push:"), false);
  assert.match(text, /challenge-migrations-db/);
  assert.match(text, /cancel-in-progress: false/);
  assert.match(text, /202612300001_supreme_q_challenge\.sql/);
  assert.match(text, /202612300002_supreme_q_challenge_payments\.sql/);
  assert.match(text, /202612300003_challenge_ownership_compliance\.sql/);
  assert.match(text, /202612300004_challenge_esign_w9\.sql/);
  assert.match(text, /202612300005_challenge_breeds\.sql/);
  assert.match(text, /202612300005_challenge_breeds\.down\.sql/);
  assert.match(text, /202612300006_challenge_waves_swaps_activity\.sql/);
  assert.match(text, /202612300006_challenge_waves_swaps_activity\.down\.sql/);
  assert.match(text, /202612300004_challenge_esign_w9\.down\.sql/);
  assert.match(text, /202612300003_challenge_ownership_compliance\.down\.sql/);
  assert.match(text, /202612300002_supreme_q_challenge_payments\.down\.sql/);
  assert.match(text, /202612300001_supreme_q_challenge\.down\.sql/);
  assert.match(text, /sxeienenawvnysnrtgyd/);
  assert.match(text, /The runner should refuse to start without DATABASE_URL/);
  assert.equal(text.includes("echo \"$url\""), false);
  assert.equal(text.includes("echo \"$DATABASE_URL\""), false);
  assert.equal(text.includes("echo \"$SUPABASE_URL\""), false);
  assert.equal(text.includes("pm2"), false);
});
