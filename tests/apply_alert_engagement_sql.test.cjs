const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { statementsOf } = require("../scripts/apply-claim-game-sql.cjs");
const {
  CHECK_SQL,
  MIGRATIONS,
  REQUIRED_COLUMNS,
  REQUIRED_TABLES,
  assertChecks,
  run,
} = require("../scripts/apply-alert-engagement-sql.cjs");

const root = path.join(__dirname, "..");
const migrationPath = (name) => path.join(root, "migrations", name);

function checkRows() {
  return [
    ...REQUIRED_TABLES.map((detail) => ({ item: "table", detail })),
    ...REQUIRED_COLUMNS.map((detail) => ({ item: "column", detail })),
    { item: "category", detail: "news=all" },
    { item: "category", detail: "onboarding_return=all" },
    { item: "category", detail: "weekly_racing_digest=all" },
    { item: "default", detail: "alert_prefs.live_racing=true" },
    { item: "default", detail: "notification_settings.enabled=true" },
    { item: "default", detail: "racing_preferences.email_enabled=true" },
  ];
}

test("the alert runner applies both files in order and keeps function bodies together", async () => {
  const first = statementsOf(fs.readFileSync(migrationPath(MIGRATIONS[0]), "utf8"));
  const second = statementsOf(fs.readFileSync(migrationPath(MIGRATIONS[1]), "utf8"));
  assert.match(first[0], /\bbegin$/);
  assert.equal(first[first.length - 1], "commit");
  assert.ok(first.some((statement) => statement.includes("touch_last_active") && statement.includes("$$")));
  assert.match(second[0], /\bbegin$/);
  assert.equal(second[second.length - 1], "commit");

  const seen = [];
  const lines = [];
  const files = MIGRATIONS.map(migrationPath);
  await run(files, {
    async query(sql) {
      seen.push(sql);
      if (sql === CHECK_SQL) return { rows: checkRows() };
      return { rows: [] };
    },
  }, (line) => lines.push(line));
  assert.deepEqual(seen, first.concat(second, [CHECK_SQL]));
  assert.deepEqual(lines.slice(0, 2), MIGRATIONS.map((name) => "Applied " + name));
  assert.equal(lines[2], "Alert schema:");
  assert.ok(lines.includes("table app_events"));
  assert.ok(lines.includes("category news=all"));
});

test("the first alert database error stops the second migration", async () => {
  const seen = [];
  await assert.rejects(
    () => run(MIGRATIONS.map(migrationPath), {
      async query(sql) {
        seen.push(sql);
        const error = new Error("relation already failing");
        error.detail = "stop here";
        throw error;
      },
    }),
    (error) => {
      assert.equal(error.message, "Migration failed: " + MIGRATIONS[0]);
      assert.equal(error.sqlError.detail, "stop here");
      return true;
    },
  );
  assert.equal(seen.length, 1);
});

test("a missing alert table fails the schema check", () => {
  const rows = checkRows().filter((row) => row.detail !== "app_events");
  assert.throws(() => assertChecks(rows), /Expected alert tables/);
});

test("the alert command refuses a missing DATABASE_URL before it asks for pg", () => {
  const result = spawnSync(process.execPath, [
    path.join(root, "scripts/apply-alert-engagement-sql.cjs"),
    migrationPath(MIGRATIONS[0]),
    migrationPath(MIGRATIONS[1]),
  ], { encoding: "utf8", env: { ...process.env, DATABASE_URL: "" } });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /DATABASE_URL is not set/);
  assert.equal(result.stdout, "");
});

test("the alert workflow is manual, checks the production project, and does not reset the server", () => {
  const text = fs.readFileSync(path.join(root, ".github/archived-workflows/alert-engagement-db.yml"), "utf8");
  assert.match(text, /workflow_dispatch:/);
  assert.doesNotMatch(text, /\n\s+push:/);
  assert.doesNotMatch(text, /\bpsql\b/);
  assert.doesNotMatch(text, /git reset/);
  assert.doesNotMatch(text, /git fetch/);
  assert.doesNotMatch(text, /\bpm2\b/);
  assert.match(text, /pg@8\.23\.1/);
  assert.match(text, /sxeienenawvnysnrtgyd/);
  for (const name of MIGRATIONS) assert.match(text, new RegExp(name));
});

test("the alert go-live check is read-only and does not print secrets", () => {
  const text = fs.readFileSync(path.join(root, ".github/workflows/alert-engagement-check.yml"), "utf8");
  assert.match(text, /workflow_dispatch:/);
  assert.match(text, /\n\s+push:\n\s+branches: \[main\]\n\s+paths:\n\s+- \.github\/workflows\/alert-engagement-check\.yml/);
  assert.doesNotMatch(text, /git reset/);
  assert.doesNotMatch(text, /pm2 reload/);
  assert.doesNotMatch(text, /pm2 restart/);
  assert.match(text, /Engagement alerts on/);
  assert.match(text, /sxeienenawvnysnrtgyd/);
});
