// Applies the upcoming-entry search migrations with Node's pg driver.
// The workflow copies this file, the SQL splitter it uses, and a private node_modules/pg onto the server.
// It does not install system packages and it does not print DATABASE_URL.
"use strict";

const fs = require("fs");
const path = require("path");
const { connectionConfig, formatError, statementsOf } = require("./apply-claim-game-sql.cjs");

const MIGRATIONS = [
  "202612290015_search_upcoming_entries.sql",
  "202612290016_stayblz_horses.sql",
];

const CHECK_SQL = `
SELECT item, detail
FROM (
  SELECT 'table' AS item, table_name AS detail
  FROM information_schema.tables
  WHERE table_schema = 'public'
    AND table_name = 'stayblz_horses'
  UNION ALL
  SELECT 'column', column_name
  FROM information_schema.columns
  WHERE table_schema = 'public'
    AND table_name = 'stayblz_horses'
    AND column_name IN (
      'id', 'horse_key', 'code', 'horse_name', 'name_norm', 'sex', 'foaled_year',
      'sire', 'dam', 'trainer', 'source', 'external_id', 'last_seen_at'
    )
  UNION ALL
  SELECT 'index', indexname
  FROM pg_indexes
  WHERE schemaname = 'public'
    AND indexname IN (
      'formfav_entries_horse_name_lower',
      'formfav_horses_horse_name_lower',
      'horse_career_starts_horse_name_lower',
      'racing_horses_name_lower',
      'stayblz_horses_horse_key',
      'stayblz_horses_external',
      'stayblz_horses_name_year',
      'stayblz_horses_name_norm',
      'stayblz_horses_horse_name_lower'
    )
  UNION ALL
  SELECT 'rls', CASE WHEN relrowsecurity THEN 'on' ELSE 'off' END
  FROM pg_class
  WHERE relname = 'stayblz_horses'
  UNION ALL
  SELECT 'count', 'stayblz_horses=' || count(*)::text
  FROM public.stayblz_horses
) checks
ORDER BY item, detail
`.trim();

const EXPECTED_COLUMNS = [
  "code",
  "dam",
  "external_id",
  "foaled_year",
  "horse_key",
  "horse_name",
  "id",
  "last_seen_at",
  "name_norm",
  "sex",
  "sire",
  "source",
  "trainer",
];

const EXPECTED_INDEXES = [
  "formfav_entries_horse_name_lower",
  "formfav_horses_horse_name_lower",
  "horse_career_starts_horse_name_lower",
  "racing_horses_name_lower",
  "stayblz_horses_external",
  "stayblz_horses_horse_key",
  "stayblz_horses_horse_name_lower",
  "stayblz_horses_name_norm",
  "stayblz_horses_name_year",
];

function assertMigrations(files) {
  const names = files.map((file) => path.basename(file));
  if (names.length !== MIGRATIONS.length || names.some((name, index) => name !== MIGRATIONS[index])) {
    throw new Error("This script only applies " + MIGRATIONS[0] + " and then " + MIGRATIONS[1] + ".");
  }
  for (const file of files) {
    if (!fs.existsSync(file)) throw new Error("SQL file is missing: " + path.basename(file));
  }
}

function assertChecks(rows) {
  const tables = rows.filter((row) => row.item === "table").map((row) => String(row.detail));
  const columns = rows.filter((row) => row.item === "column").map((row) => String(row.detail)).sort();
  const indexes = rows.filter((row) => row.item === "index").map((row) => String(row.detail)).sort();
  const rls = rows.filter((row) => row.item === "rls").map((row) => String(row.detail));
  const counts = rows.filter((row) => row.item === "count").map((row) => String(row.detail));
  if (tables.join(",") !== "stayblz_horses") throw new Error("Expected table stayblz_horses.");
  if (columns.join(",") !== EXPECTED_COLUMNS.join(",")) throw new Error("Expected stayblz_horses columns are missing.");
  if (indexes.join(",") !== EXPECTED_INDEXES.join(",")) throw new Error("Expected search indexes are missing.");
  if (rls.join(",") !== "on") throw new Error("Expected row level security on stayblz_horses.");
  if (counts.length !== 1) throw new Error("Expected a row count for stayblz_horses.");
}

async function inspect(client, log = console.log, label = "Search schema") {
  try {
    const check = await client.query(CHECK_SQL);
    const rows = check && Array.isArray(check.rows) ? check.rows : [];
    log(label + ":");
    if (!rows.length) log("(none)");
    for (const row of rows) log(String(row.item) + " " + String(row.detail));
    return rows;
  } catch (error) {
    log(label + ": unavailable");
    return [];
  }
}

async function run(files, client, log = console.log) {
  assertMigrations(files);
  await inspect(client, log, "Search schema before");
  for (const file of files) {
    const statements = statementsOf(fs.readFileSync(file, "utf8"));
    for (const statement of statements) {
      try {
        await client.query(statement);
      } catch (error) {
        const failed = new Error("Migration failed: " + path.basename(file));
        failed.sqlError = error;
        throw failed;
      }
    }
    log("Applied " + path.basename(file));
  }
  let check;
  try {
    check = await client.query(CHECK_SQL);
  } catch (error) {
    const failed = new Error("Search schema check failed.");
    failed.sqlError = error;
    throw failed;
  }
  const rows = check && Array.isArray(check.rows) ? check.rows : [];
  assertChecks(rows);
  log("Search schema after:");
  for (const row of rows) log(String(row.item) + " " + String(row.detail));
  return rows;
}

async function main(env = process.env, files = process.argv.slice(2)) {
  const url = env.DATABASE_URL == null ? "" : String(env.DATABASE_URL).trim();
  if (!url) {
    throw new Error("DATABASE_URL is not set in the server .env. This workflow does not invent a connection.");
  }
  assertMigrations(files);
  let Client;
  try {
    Client = require("pg").Client;
  } catch {
    throw new Error("Node's pg module is not available next to this script. This run does not install system packages.");
  }
  let config;
  try {
    config = connectionConfig(url);
  } catch (error) {
    if (error && error.code === "MODULE_NOT_FOUND") {
      throw new Error("Node's pg module is not available next to this script. This run does not install system packages.");
    }
    throw new Error("DATABASE_URL could not be read as a Postgres connection string.");
  }
  config.application_name = "stayblz-search-upcoming-entries-db";
  const secret = typeof config.password === "string" ? config.password : "";
  const client = new Client(config);
  client.on("error", () => {});
  let connected = false;
  try {
    await client.connect();
    connected = true;
    await run(files, client);
  } catch (error) {
    if (!connected) {
      const failed = new Error("Could not connect to the database.");
      failed.sqlError = error;
      failed.secret = secret;
      throw failed;
    }
    error.secret = secret;
    throw error;
  } finally {
    try {
      await client.end();
    } catch {
      // The migration error is the one to report.
    }
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(formatError(error, error && error.secret));
    process.exit(1);
  });
}

module.exports = {
  CHECK_SQL,
  EXPECTED_COLUMNS,
  EXPECTED_INDEXES,
  MIGRATIONS,
  assertChecks,
  assertMigrations,
  run,
};
