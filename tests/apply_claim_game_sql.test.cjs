const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const {
  CHECK_SQL,
  MIGRATIONS,
  PROFILE_CHECK_SQL,
  assertMigrations,
  connectionConfig,
  formatError,
  redact,
  run,
  statementsOf,
} = require("../scripts/apply-claim-game-sql.cjs");

const root = path.join(__dirname, "..");
const migrationPath = (name) => path.join(root, "migrations", name);

test("the runner sends one statement at a time and keeps the function body together", async () => {
  const body = statementsOf("begin;\nselect 'a;b';\ncreate function f() returns int as $fn$\nbegin\n  perform 1;\nend;\n$fn$;\ncommit;\n");
  assert.deepEqual(body.map((statement) => statement.split("\n")[0]), ["begin", "select 'a;b'", "create function f() returns int as $fn$", "commit"]);
  assert.match(body[2], /perform 1;/);
  assert.equal(body[3], "commit");

  const seen = [];
  const rows = [
    ["claim_game_consents", "0"],
    ["claim_game_profiles", "0"],
    ["claim_game_scout_briefs", "0"],
    ["claim_game_scout_reports", "0"],
    ["claim_game_value_actions", "0"],
    ["claim_game_value_entries", "0"],
    ["claim_game_value_reports", "0"],
    ["claim_game_watchlist", "0"],
  ].map(([table_name, row_count]) => ({ table_name, row_count }));
  const lines = [];
  const files = MIGRATIONS.map(migrationPath);
  await run(files, {
    async query(sql) {
      seen.push(sql);
      if (sql === CHECK_SQL) return { rows };
      if (sql === PROFILE_CHECK_SQL) return { rows: [{ name_key: true, claiming_value: true }] };
      return { rows: [] };
    },
  }, (line) => lines.push(line));
  const first = statementsOf(fs.readFileSync(files[0], "utf8"));
  const second = statementsOf(fs.readFileSync(files[1], "utf8"));
  const third = statementsOf(fs.readFileSync(files[2], "utf8"));
  assert.deepEqual(seen, first.concat(second, third, [CHECK_SQL, PROFILE_CHECK_SQL]));
  const fn = second.filter((statement) => statement.includes("as $fn$"));
  assert.equal(fn.length, 1);
  assert.match(fn[0], /entry_key/);
  assert.ok(fn[0].split(";").length > 3);
  const price = second.filter((statement) => statement.includes("$50k+"));
  assert.equal(price.length, 1);
  assert.match(price[0], /create table/i);
  assert.deepEqual(lines.slice(0, 3), MIGRATIONS.map((name) => "Applied " + name));
  assert.equal(lines[3], "Claim Game tables:");
  assert.equal(lines.length, 14);
  assert.equal(lines[4], "claim_game_consents 0");
  assert.equal(lines[12], "claim_game_value_entries.name_key yes");
  assert.equal(lines[13], "stayblz_ai_usage_logs_feature_check claiming_value yes");
});

test("the first database error stops the second migration", async () => {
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

test("errors are printed without the connection string or the password", () => {
  const password = "s".repeat(12);
  const url = "postgres://stayblz:" + password + "@db.example.test/stayblz";
  const error = new Error("Migration failed: " + MIGRATIONS[0] + " " + url);
  error.sqlError = { message: "password " + password, detail: url };
  const text = formatError(error, password);
  assert.match(text, /Migration failed/);
  assert.match(text, /ERROR: password \[redacted\]/);
  assert.match(text, /DETAIL: postgres:\/\/\[redacted\]/);
  assert.equal(text.includes(password), false);
  assert.equal(text.includes("db.example.test"), false);
  assert.equal(redact("see " + url, password), "see postgres://[redacted]");
});

test("the command refuses a missing DATABASE_URL before it asks for pg", () => {
  const result = spawnSync(process.execPath, [
    path.join(root, "scripts/apply-claim-game-sql.cjs"),
    ...MIGRATIONS.map(migrationPath),
  ], { encoding: "utf8", env: { ...process.env, DATABASE_URL: "" } });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /DATABASE_URL is not set/);
  assert.equal(result.stdout, "");
});

test("a refused run does not print the database password", () => {
  const password = "s".repeat(12);
  const url = "postgres://stayblz:" + password + "@127.0.0.1:1/stayblz?sslmode=disable";
  const result = spawnSync(process.execPath, [
    path.join(root, "scripts/apply-claim-game-sql.cjs"),
    ...MIGRATIONS.map(migrationPath),
  ], { encoding: "utf8", env: { ...process.env, DATABASE_URL: url } });
  assert.notEqual(result.status, 0);
  const output = (result.stdout || "") + (result.stderr || "");
  assert.equal(output.includes(password), false);
  assert.equal(output.includes(url), false);
  assert.match(output, /pg module is not available|Could not connect to the database/);
});

test("sslmode=require follows psql and does not verify the certificate", (t) => {
  try {
    require.resolve("pg-connection-string");
  } catch {
    return t.skip("pg-connection-string is not installed");
  }
  const required = connectionConfig("postgres://stayblz@127.0.0.1:5432/stayblz?sslmode=require");
  assert.equal(required.ssl.rejectUnauthorized, false);
  assert.equal(required.connectionTimeoutMillis, 20000);
  assert.equal(required.application_name, "stayblz-claim-game-db");
  assert.equal(required.connectionString, undefined);
  const disabled = connectionConfig("postgres://stayblz@127.0.0.1:5432/stayblz?sslmode=disable");
  assert.equal(disabled.ssl, false);
  const verified = connectionConfig("postgres://stayblz@127.0.0.1:5432/stayblz?sslmode=verify-full");
  assert.notEqual(verified.ssl && verified.ssl.rejectUnauthorized, false);
  const omitted = connectionConfig("postgres://stayblz@127.0.0.1:5432/stayblz");
  assert.equal(omitted.ssl.rejectUnauthorized, false);
});

test("the workflow is manual and does not reset the server checkout", () => {
  const text = fs.readFileSync(path.join(root, ".github/workflows/claim-game-db.yml"), "utf8");
  assert.match(text, /workflow_dispatch:/);
  assert.doesNotMatch(text, /\n\s+push:/);
  assert.doesNotMatch(text, /\bpsql\b/);
  assert.doesNotMatch(text, /git reset/);
  assert.doesNotMatch(text, /git fetch/);
  assert.doesNotMatch(text, /\bpm2\b/);
  assert.match(text, /pg@8\.23\.1/);
  for (const name of MIGRATIONS) assert.match(text, new RegExp(name));
});

test("the runner refuses any file list other than the three Claim Game migrations", () => {
  assert.throws(
    () => assertMigrations(MIGRATIONS.slice(0, 2).map(migrationPath)),
    (error) => /202612280005_claim_game_value_profile\.sql/.test(error.message),
  );
});

test("the three Claim Game files apply on a scratch database, and a later error stops the profile migration", async () => {
  const { PGlite } = require("@electric-sql/pglite");
  const db = new PGlite();
  await db.exec(
    "create schema auth; create table auth.users(id uuid primary key, email text);" +
      "create role anon; create role authenticated; create role service_role bypassrls;" +
      "create table public.stayblz_ai_usage_logs (" +
      "id uuid primary key, user_id uuid not null references auth.users(id) on delete cascade," +
      "feature text not null check (feature in (" +
      "'barn_copilot', 'sale_hip_analyze', 'stallion_match', 'race_briefing', 'invoice_draft', 'listing_writer'" +
      ")), credits_used integer not null, overage_cents integer not null default 0," +
      "input_tokens integer not null default 0, output_tokens integer not null default 0," +
      "model text not null, status text not null, created_at timestamptz not null default now());",
  );
  const client = {
    async query(sql) {
      const text = String(sql).replace(/^\uFEFF/, "").trim();
      if (/^select\b/i.test(text)) return db.query(text);
      await db.exec(sql);
      return { rows: [] };
    },
  };
  const lines = [];
  const rows = await run(MIGRATIONS.map(migrationPath), client, (line) => lines.push(line));
  assert.equal(rows.length, 8);
  assert.deepEqual(rows.map((row) => row.table_name), [
    "claim_game_consents",
    "claim_game_profiles",
    "claim_game_scout_briefs",
    "claim_game_scout_reports",
    "claim_game_value_actions",
    "claim_game_value_entries",
    "claim_game_value_reports",
    "claim_game_watchlist",
  ]);
  assert.ok(rows.every((row) => row.row_count === "0" || row.row_count === 0));
  assert.equal(lines.at(-2), "claim_game_value_entries.name_key yes");
  assert.equal(lines.at(-1), "stayblz_ai_usage_logs_feature_check claiming_value yes");
  await run(MIGRATIONS.map(migrationPath), client, () => {});

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claim-game-sql-"));
  try {
    fs.copyFileSync(migrationPath(MIGRATIONS[0]), path.join(dir, MIGRATIONS[0]));
    fs.writeFileSync(path.join(dir, MIGRATIONS[1]), "select not_a_column from public.claim_game_consents;\n");
    fs.copyFileSync(migrationPath(MIGRATIONS[2]), path.join(dir, MIGRATIONS[2]));
    const fresh = new PGlite();
    await fresh.exec(
      "create schema auth; create table auth.users(id uuid primary key, email text);" +
        "create role anon; create role authenticated; create role service_role bypassrls;",
    );
    const stopping = {
      async query(sql) {
        const text = String(sql).replace(/^\uFEFF/, "").trim();
        if (/^select\b/i.test(text)) return fresh.query(text);
        await fresh.exec(sql);
        return { rows: [] };
      },
    };
    await assert.rejects(
      () => run(MIGRATIONS.map((name) => path.join(dir, name)), stopping, () => {}),
      (error) => error.message === "Migration failed: " + MIGRATIONS[1],
    );
    const left = await fresh.query("select to_regclass('public.claim_game_consents') as consents, to_regclass('public.claim_game_value_reports') as reports");
    assert.equal(left.rows[0].consents, "claim_game_consents");
    assert.equal(left.rows[0].reports, null);
    await fresh.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  await db.close();
});
