// The paper-ticket migration runner accepts only the listed apply files, or the down files,
// and checks that the new tables, indexes, and racing_fan role exist after apply.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { filesFor, assertFiles, assertChecks, APPLY, ROLLBACK, INDEXES, TABLES } = require("../scripts/apply-paper-ticket-coach-sql.cjs");

const dir = path.join(__dirname, "..", "migrations");
const rows = (tables, indexes, role) => [
  ...tables.map((name) => ({ detail: "table " + name })),
  ...indexes.map((name) => ({ detail: "index " + name })),
  ...(role ? [{ detail: "role racing_fan" }] : []),
];

test("apply runs both paper-ticket migrations, and rollback runs the down files in reverse", () => {
  assert.deepEqual(filesFor("apply"), APPLY);
  assert.deepEqual(filesFor("rollback"), ROLLBACK);
  assert.equal(APPLY[0], "202701040001_paper_ticket_coach.sql");
  assert.equal(APPLY[1], "202701040002_racing_fan_persona.sql");
  assert.throws(() => filesFor("drop"), /apply or rollback/);
  assertFiles("apply", filesFor("apply").map((name) => path.join(dir, name)));
  assertFiles("rollback", filesFor("rollback").map((name) => path.join(dir, name)));
});

test("schema checks require the paper-ticket tables, indexes, and racing_fan after apply", () => {
  assert.equal(TABLES.length, 5);
  assert.equal(INDEXES.length, 4);
  assertChecks("apply", rows(TABLES, INDEXES, true));
  assertChecks("rollback", []);
  assert.throws(() => assertChecks("apply", rows(TABLES, [], true)), /indexes/);
  assert.throws(() => assertChecks("rollback", rows(TABLES, INDEXES, true)), /gone/);
});

test("the paper-ticket apply and flag workflows are manual and do not run on push", () => {
  for (const file of [
    "apply-paper-ticket-coach-migration.yml",
    "paper-ticket-coach-flag-on.yml",
    "paper-ticket-coach-flag-off.yml",
  ]) {
    const text = fs.readFileSync(path.join(__dirname, "..", ".github/workflows", file), "utf8");
    assert.match(text, /workflow_dispatch/);
    assert.equal(text.includes("push:"), false);
  }
  const apply = fs.readFileSync(path.join(__dirname, "..", ".github/workflows/apply-paper-ticket-coach-migration.yml"), "utf8");
  assert.match(apply, /202701040001_paper_ticket_coach\.sql/);
  assert.match(apply, /202701040002_racing_fan_persona\.sql/);
  assert.match(apply, /sxeienenawvnysnrtgyd/);
});
