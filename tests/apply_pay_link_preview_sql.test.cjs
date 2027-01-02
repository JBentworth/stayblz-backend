// The pay-link preview runner accepts only the two apply files, or the two down files in reverse order.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { filesFor, assertFiles, assertChecks, APPLY, ROLLBACK } = require("../scripts/apply-pay-link-preview-sql.cjs");

const dir = path.join(__dirname, "..", "migrations");

test("apply runs 006 then 007, and rollback runs the down files in reverse", () => {
  assert.deepEqual(filesFor("apply"), APPLY);
  assert.deepEqual(filesFor("rollback"), ROLLBACK);
  assert.equal(APPLY[0], "202701010006_short_pay_links.sql");
  assert.equal(APPLY[1], "202701010007_pay_preview_message.sql");
  assert.equal(ROLLBACK[0], "202701010007_pay_preview_message.down.sql");
  assert.equal(ROLLBACK[1], "202701010006_short_pay_links.down.sql");
  assert.throws(() => filesFor("drop"), /apply or rollback/);
  assertFiles("apply", filesFor("apply").map((name) => path.join(dir, name)));
  assertFiles("rollback", filesFor("rollback").map((name) => path.join(dir, name)));
  assert.throws(() => assertFiles("apply", filesFor("rollback").map((name) => path.join(dir, name))), /006/);
});

test("schema checks require the short-link functions and preview message column after apply, and neither after rollback", () => {
  const functions = ["billing_by_token", "billing_invoice_send", "billing_new_pay_token", "billing_pay_preview", "billing_pay_token_ok"].map((detail) => ({ item: "function", detail }));
  const columns = [{ item: "column", detail: "billing_merchants.pay_preview_message" }];
  assertChecks("apply", [...functions, ...columns]);
  assertChecks("rollback", [
    { item: "function", detail: "billing_by_token" },
    { item: "function", detail: "billing_invoice_send" },
  ]);
  assert.throws(() => assertChecks("apply", functions), /preview message column/);
  assert.throws(() => assertChecks("rollback", [...functions, ...columns]), /gone/);
  assert.throws(() => assertChecks("apply", [...functions.filter((row) => row.detail !== "billing_invoice_send"), ...columns]), /billing_invoice_send/);
});

test("the short pay-link migration does not redefine billing_invoice_send", () => {
  const up = fs.readFileSync(path.join(dir, "202701010006_short_pay_links.sql"), "utf8");
  const down = fs.readFileSync(path.join(dir, "202701010006_short_pay_links.down.sql"), "utf8");
  assert.equal(/create or replace function public\.billing_invoice_send/.test(up), false);
  assert.equal(up.includes("revoked_at"), false);
  assert.match(down, /billing_invoice_send is unchanged/);
});

test("the pay-link preview apply workflow is manual and does not run on push", () => {
  const text = fs.readFileSync(path.join(__dirname, "..", ".github/archived-workflows/apply-pay-link-preview-migration.yml"), "utf8");
  assert.match(text, /workflow_dispatch/);
  assert.equal(text.includes("push:"), false);
  assert.match(text, /202701010006_short_pay_links\.sql/);
  assert.match(text, /202701010007_pay_preview_message\.sql/);
  assert.match(text, /202701010007_pay_preview_message\.down\.sql/);
  assert.match(text, /202701010006_short_pay_links\.down\.sql/);
  assert.match(text, /sxeienenawvnysnrtgyd/);
});
