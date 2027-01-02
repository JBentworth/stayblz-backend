const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const {
  CHECK_SQL,
  MIGRATIONS,
  run,
  statementsOf,
} = require("../scripts/apply-google-passkeys-sql.cjs");

const root = path.join(__dirname, "..");
const migrationPath = (name) => path.join(root, "migrations", name);

test("the Google and passkey runner applies only that migration and checks three tables", async () => {
  const seen = [];
  const rows = [
    ["account_google_links", "0"],
    ["account_passkeys", "0"],
    ["webauthn_challenges", "0"],
  ].map(([table_name, row_count]) => ({ table_name, row_count }));
  const lines = [];
  const files = MIGRATIONS.map(migrationPath);
  await run(files, {
    async query(sql) {
      seen.push(sql);
      if (sql === CHECK_SQL) return { rows };
      return { rows: [] };
    },
  }, (line) => lines.push(line));
  const statements = statementsOf(fs.readFileSync(files[0], "utf8"));
  assert.deepEqual(seen, statements.concat([CHECK_SQL]));
  assert.ok(statements.some((statement) => /create table if not exists public\.account_passkeys/i.test(statement)));
  assert.deepEqual(lines, [
    "Applied " + MIGRATIONS[0],
    "Google and passkey tables:",
    "account_google_links 0",
    "account_passkeys 0",
    "webauthn_challenges 0",
  ]);
});

test("a wrong file is refused before any statement runs", async () => {
  const seen = [];
  await assert.rejects(
    () => run([migrationPath("202612280002_claim_game.sql")], {
      async query(sql) {
        seen.push(sql);
        return { rows: [] };
      },
    }),
    (error) => {
      assert.match(error.message, /202612280006_google_and_passkeys\.sql/);
      return true;
    },
  );
  assert.equal(seen.length, 0);
});

test("the first database error stops the migration", async () => {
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

test("the database workflow is manual and does not reload the API", () => {
  const text = fs.readFileSync(path.join(root, ".github/archived-workflows/google-passkeys-db.yml"), "utf8");
  assert.match(text, /workflow_dispatch:/);
  assert.doesNotMatch(text, /\n\s+push:/);
  assert.doesNotMatch(text, /\bpsql\b/);
  assert.doesNotMatch(text, /git reset/);
  assert.doesNotMatch(text, /git fetch/);
  assert.doesNotMatch(text, /\bpm2\b/);
  assert.match(text, /pg@8\.23\.1/);
  assert.match(text, /202612280006_google_and_passkeys\.sql/);
  assert.doesNotMatch(text, /202612280005_claim_game_value_profile\.sql/);
  assert.match(text, /account_google_links|apply-google-passkeys-sql/);
});

test("the flag workflow is manual, turns passkeys on, and does not print secrets", () => {
  const text = fs.readFileSync(path.join(root, ".github/workflows/google-passkeys-on.yml"), "utf8");
  assert.match(text, /workflow_dispatch:/);
  assert.doesNotMatch(text, /\n\s+push:/);
  assert.match(text, /FEATURE_PASSKEYS on/);
  assert.match(text, /FEATURE_GOOGLE_SIGNIN on/);
  assert.match(text, /GOOGLE_OAUTH_CLIENT_ID/);
  assert.match(text, /pm2 reload ecosystem\.config\.cjs --update-env/);
  assert.doesNotMatch(text, /echo "\$NEW_GOOGLE/);
  assert.doesNotMatch(text, /echo "\$\{NEW_GOOGLE/);
  assert.doesNotMatch(text, /git reset/);
  assert.doesNotMatch(text, /apply-google-passkeys-sql/);
  assert.doesNotMatch(text, /DATABASE_URL/);
});

test("the migration applies twice on a scratch database", async () => {
  const { PGlite } = require("@electric-sql/pglite");
  const db = new PGlite();
  await db.exec(
    "create table public.accounts(id uuid primary key);" +
      "create role anon; create role authenticated; create role service_role bypassrls;",
  );
  const client = {
    async query(sql) {
      const text = String(sql).replace(/^\uFEFF/, "").trim();
      if (/^select\b/i.test(text)) return db.query(text);
      await db.exec(sql);
      return { rows: [] };
    },
  };
  const files = MIGRATIONS.map(migrationPath);
  const rows = await run(files, client, () => {});
  assert.deepEqual(rows.map((row) => row.table_name), [
    "account_google_links",
    "account_passkeys",
    "webauthn_challenges",
  ]);
  await run(files, client, () => {});
  await db.close();
});
