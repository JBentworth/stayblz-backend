// The Challenge-migration runner accepts only the listed apply files, or the down files in reverse.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { filesFor, assertFiles, assertChecks, APPLY, ROLLBACK, TABLES, COLUMNS, SERVICE_GRANTS, CHECK_SQL, run } = require("../scripts/apply-challenge-sql.cjs");
const { statementsOf } = require("../scripts/apply-claim-game-sql.cjs");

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
  assert.equal(APPLY[6], "202701070007_challenge_breed_programs.sql");
  assert.equal(ROLLBACK[0], "202701070007_challenge_breed_programs.down.sql");
  assert.equal(ROLLBACK[1], "202612300006_challenge_waves_swaps_activity.down.sql");
  assert.equal(ROLLBACK[2], "202612300005_challenge_breeds.down.sql");
  assert.equal(ROLLBACK[3], "202612300004_challenge_esign_w9.down.sql");
  assert.equal(ROLLBACK[4], "202612300003_challenge_ownership_compliance.down.sql");
  assert.equal(ROLLBACK[5], "202612300002_supreme_q_challenge_payments.down.sql");
  assert.equal(ROLLBACK[6], "202612300001_supreme_q_challenge.down.sql");
  assert.throws(() => filesFor("drop"), /apply or rollback/);
  assertFiles("apply", filesFor("apply").map((name) => path.join(dir, name)));
  assertFiles("rollback", filesFor("rollback").map((name) => path.join(dir, name)));
  assert.throws(() => assertFiles("apply", filesFor("rollback").map((name) => path.join(dir, name))), /001/);
});

function applyRows(overrides = {}) {
  return [
    ...TABLES.map((detail) => ({ item: "table", detail })),
    ...COLUMNS.map((detail) => ({ item: "column", detail })),
    { item: "rls", detail: "challenge_activity_events" },
    ...SERVICE_GRANTS.map((detail) => ({ item: "service_grant", detail })),
    ...(overrides.extra || []),
  ];
}

test("schema checks require the Challenge tables after apply and none after rollback", () => {
  const rows = applyRows();
  assertChecks("apply", rows);
  assertChecks("rollback", []);
  assert.throws(() => assertChecks("apply", []), /Challenge tables/);
  assert.throws(() => assertChecks("apply", rows.filter((row) => row.item !== "column")), /breed, wave, and split columns/);
  assert.throws(() => assertChecks("apply", rows.filter((row) => row.item !== "rls")), /RLS/);
  assert.throws(() => assertChecks("apply", rows.concat([{ item: "browser_grant", detail: "anon:SELECT" }])), /browser roles/);
  assert.throws(() => assertChecks("apply", rows.concat([{ item: "policy", detail: "open=anon" }])), /service_role only/);
  assertChecks("apply", rows.concat([{ item: "policy", detail: "service_only=service_role" }]));
  assert.throws(() => assertChecks("rollback", rows), /gone/);
  assert.match(CHECK_SQL, /challenge_stallion_slots/);
  assert.match(CHECK_SQL, /challenge_nominations/);
  assert.match(CHECK_SQL, /breed/);
  assert.match(CHECK_SQL, /founding_wave_fee/);
  assert.match(CHECK_SQL, /purse_pool_split/);
  assert.match(CHECK_SQL, /admin_reserve_split/);
  assert.match(CHECK_SQL, /challenge_activity_events/);
  assert.match(CHECK_SQL, /relrowsecurity/);
  assert.match(CHECK_SQL, /service_role/);
  assert.match(CHECK_SQL, /pg_policies/);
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
  assert.match(text, /202701070007_challenge_breed_programs\.sql/);
  assert.match(text, /202701070007_challenge_breed_programs\.down\.sql/);
  assert.match(text, /202612300004_challenge_esign_w9\.down\.sql/);
  assert.match(text, /202612300003_challenge_ownership_compliance\.down\.sql/);
  assert.match(text, /202612300002_supreme_q_challenge_payments\.down\.sql/);
  assert.match(text, /202612300001_supreme_q_challenge\.down\.sql/);
  assert.match(text, /sxeienenawvnysnrtgyd/);
  assert.match(text, /breed on challenge_stallion_slots/);
  assert.match(text, /challenge_activity_events has RLS enabled with service_role-only access/);
  assert.match(text, /The runner should refuse to start without DATABASE_URL/);
  assert.equal(text.includes("echo \"$url\""), false);
  assert.equal(text.includes("echo \"$DATABASE_URL\""), false);
  assert.equal(text.includes("echo \"$SUPABASE_URL\""), false);
  assert.equal(text.includes("pm2"), false);
});

test("Challenge migrations 0001-0007 apply twice, including after 0001-0004 are already present", async () => {
  const { PGlite } = require("@electric-sql/pglite");
  const db = new PGlite();
  await db.exec(
    "create table public.accounts(id uuid primary key);" +
      "create table public.owner_horses(id uuid primary key);" +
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
  const files = APPLY.map((name) => path.join(dir, name));
  try {
    for (const name of APPLY.slice(0, 4)) {
      for (const statement of statementsOf(fs.readFileSync(path.join(dir, name), "utf8"))) {
        await client.query(statement);
      }
    }
    const first = await run("apply", files, client, () => {});
    assertChecks("apply", first);
    const second = await run("apply", files, client, () => {});
    assertChecks("apply", second);
    const breed = await db.query(
      "select table_name, column_name from information_schema.columns where table_schema='public' and column_name='breed' and table_name in ('challenge_stallion_slots','challenge_nominations') order by table_name",
    );
    assert.deepEqual(
      breed.rows.map((row) => row.table_name),
      ["challenge_nominations", "challenge_stallion_slots"],
    );
    const waves = await db.query(
      "select column_name from information_schema.columns where table_schema='public' and table_name='challenge_config' and column_name in ('founding_wave_fee','open_wave_fee','purse_pool_split','admin_reserve_split') order by column_name",
    );
    assert.deepEqual(
      waves.rows.map((row) => row.column_name),
      ["admin_reserve_split", "founding_wave_fee", "open_wave_fee", "purse_pool_split"],
    );
    const activity = await db.query(
      "select c.relrowsecurity from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relname='challenge_activity_events'",
    );
    assert.equal(activity.rows[0] && activity.rows[0].relrowsecurity, true);
  } finally {
    await db.close();
  }
});
