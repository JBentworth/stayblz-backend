const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
  assertPair,
  filesFor,
  migrationName,
  readRequest,
  stripTransaction,
  tableNames,
} = require("../scripts/apply-migration-sql.cjs");

const root = path.join(__dirname, "..");
const migrations = path.join(root, "migrations");

test("apply and rollback pick the named migration and its down file", () => {
  assert.equal(migrationName("202701090003_barn_watch_monitoring.sql"), "202701090003_barn_watch_monitoring.sql");
  assert.deepEqual(filesFor("apply", "202701090003_barn_watch_monitoring.sql"), ["202701090003_barn_watch_monitoring.sql"]);
  assert.deepEqual(filesFor("rollback", "202701090004_barn_watch_devices.sql"), ["202701090004_barn_watch_devices.down.sql"]);
  assert.throws(() => migrationName("../secret.sql"), /migrations folder/);
  assert.throws(() => migrationName("202701090003_barn_watch_monitoring.down.sql"), /migrations folder/);
  assertPair(migrations, "202701090003_barn_watch_monitoring.sql");
  assertPair(migrations, "202701090004_barn_watch_devices.sql");
  assertPair(migrations, "202701090006_community_search_name_idx.sql");
  assertPair(migrations, "202701090007_qa_read_indexes.sql");
});

test("the QA read indexes stay unapplied until a separate apply request", () => {
  assert.equal(fs.existsSync(path.join(root, "db/apply-requests/202701090007_qa_read_indexes.apply")), false);
  const sql = fs.readFileSync(path.join(migrations, "202701090007_qa_read_indexes.sql"), "utf8");
  const down = fs.readFileSync(path.join(migrations, "202701090007_qa_read_indexes.down.sql"), "utf8");
  assert.match(sql, /create index if not exists racing_horses_name_lower/);
  assert.match(sql, /create index if not exists horse_nominations_horse_race/);
  assert.equal(/create\s+index\s+concurrently/i.test(sql), false);
  assert.equal(/drop\s+index\s+concurrently/i.test(down), false);
  assert.match(down, /drop index if exists public\.racing_horses_name_lower/);
  assert.match(down, /drop index if exists public\.horse_nominations_horse_race/);
});

test("the community search index stays unapplied until a separate apply request", () => {
  assert.equal(fs.existsSync(path.join(root, "db/apply-requests/202701090006_community_search_name_idx.apply")), false);
  const sql = fs.readFileSync(path.join(migrations, "202701090006_community_search_name_idx.sql"), "utf8");
  const down = fs.readFileSync(path.join(migrations, "202701090006_community_search_name_idx.down.sql"), "utf8");
  assert.match(sql, /create index if not exists owner_horses_name_trgm/);
  assert.equal(/create\s+index\s+concurrently/i.test(sql), false);
  assert.equal(/drop\s+index\s+concurrently/i.test(down), false);
  assert.match(down, /drop index if exists public\.owner_horses_name_trgm/);
});

test("request files need apply or rollback and an approver", () => {
  const parsed = readRequest("apply\napproved-by: Jason Berry 2026-12-31 22:36 MT\n");
  assert.equal(parsed.direction, "apply");
  assert.match(parsed.approvedBy, /Jason Berry/);
  assert.throws(() => readRequest("apply\n"), /approved-by/);
  assert.throws(() => readRequest("maybe\napproved-by: Jason Berry\n"), /apply or rollback/);
});

test("table checks read the Barn Watch migration tables", () => {
  const sql = fs.readFileSync(path.join(migrations, "202701090003_barn_watch_monitoring.sql"), "utf8");
  assert.deepEqual(tableNames(sql), ["barn_watch_monitoring", "barn_watch_training_clips"]);
  assert.equal(/^\s*begin\s*;/im.test(stripTransaction(sql)), false);
  assert.match(stripTransaction(sql), /create table if not exists public\.barn_watch_monitoring/);
});

const outstandingApply = [
  "202612310002_chunk4_read_speed",
  "202612310003_barn_office_read_indexes",
  "202612310004_challenge_racing_tasks_speed",
  "202612310005_remaining_routes_speed",
  "202612310006_reproduction_hybrid",
  "202612310007_challenge_drawn_signature_size",
  "202701010001_session_avatar_catalog_reads",
  "202701020001_registry_markings_confirmed",
];

test("outstanding production apply requests name a matching SQL pair and an approver", () => {
  for (const name of outstandingApply) {
    const requestPath = path.join(root, "db/apply-requests", name + ".apply");
    const parsed = readRequest(fs.readFileSync(requestPath, "utf8"));
    assert.equal(parsed.direction, "apply");
    assert.equal(parsed.approvedBy, "Jason Berry 2027-01-02 finish all outstanding work");
    assertPair(migrations, name + ".sql");
    const sql = fs.readFileSync(path.join(migrations, name + ".sql"), "utf8");
    const down = fs.readFileSync(path.join(migrations, name + ".down.sql"), "utf8");
    assert.equal(/create\s+index\s+concurrently/i.test(sql), false);
    assert.equal(/drop\s+index\s+concurrently/i.test(down), false);
    assert.equal(/^\s*delete\s+from\s+/im.test(sql), false);
    assert.equal(/drop\s+table\s+(?!if\s+exists)/i.test(sql), false);
  }
  assert.equal(fs.existsSync(path.join(root, "db/apply-requests/202612310009_stallion_stud_fee_accuracy.apply")), false);
  assert.equal(fs.existsSync(path.join(root, "db/apply-requests/202612310008_registry_account_signature.apply")), false);
});

test("the apply migration workflow runs on request files and uploads to the home directory", () => {
  const text = fs.readFileSync(path.join(root, ".github/workflows/apply-migration.yml"), "utf8");
  assert.match(text, /name: Apply migration/);
  assert.match(text, /workflow_dispatch/);
  assert.match(text, /db\/apply-requests\/\*\*/);
  assert.match(text, /--diff-filter=A/);
  const script = fs.readFileSync(path.join(root, "scripts/apply-migration-sql.cjs"), "utf8");
  assert.match(script, /schema_migrations/);
  assert.match(script, /already exist/);
  assert.match(text, /\$HOST:\$REMOTE_TGZ/);
  assert.match(text, /archive="\$HOME\/stayblz-apply-migration-sql-/);
  assert.equal(text.includes("/tmp/stayblz-apply-migration-sql-"), false);
  assert.equal(text.includes("echo \"$DATABASE_URL\""), false);
  assert.match(text, /GITHUB_STEP_SUMMARY/);
});
