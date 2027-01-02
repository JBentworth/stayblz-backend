const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { filesFor, assertFiles, assertChecks, sendReady, APPLY } = require("../scripts/apply-invoice-send-without-payments-sql.cjs");

const dir = path.join(__dirname, "..", "migrations");

test("apply runs the invoice send without payments migration", () => {
  assert.deepEqual(filesFor("apply"), APPLY);
  assert.equal(APPLY[0], "202701080009_invoice_send_without_payments.sql");
  assert.throws(() => filesFor("rollback"), /apply/);
  assertFiles("apply", filesFor("apply").map((name) => path.join(dir, name)));
});

test("schema checks require send to allow a missing merchant", () => {
  assertChecks([{ detail: "has_merchant boolean" }]);
  assert.throws(() => assertChecks([{ detail: "raise exception 'payments_not_set_up'" }]), /missing merchant|payment setup/);
  assert.equal(sendReady([{ detail: "has_merchant boolean" }]), true);
});

test("the invoice send migration workflow runs on the migration paths and stays manual too", () => {
  const text = fs.readFileSync(path.join(__dirname, "..", ".github/archived-workflows/apply-invoice-send-without-payments-migration.yml"), "utf8");
  assert.match(text, /workflow_dispatch/);
  assert.match(text, /push:/);
  assert.match(text, /migrations\/202701080009_invoice_send_without_payments\.sql/);
  assert.match(text, /migrations\/202701080009_invoice_send_without_payments\.apply/);
  assert.match(text, /sxeienenawvnysnrtgyd/);
  assert.equal(text.includes("echo \"$DATABASE_URL\""), false);
  assert.equal(fs.existsSync(path.join(dir, "202701080009_invoice_send_without_payments.down.sql")), true);
});
