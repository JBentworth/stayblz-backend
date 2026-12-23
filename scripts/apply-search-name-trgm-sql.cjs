// Applies migrations/202612290017_search_name_trgm.sql with Node's pg driver.
// The workflow copies this file, the SQL splitter it uses, and a private node_modules/pg onto the server.
// It does not install system packages and it does not print DATABASE_URL.
"use strict";

const fs = require("fs");
const path = require("path");
const { connectionConfig, formatError, statementsOf } = require("./apply-claim-game-sql.cjs");

const MIGRATION = "202612290017_search_name_trgm.sql";

const EXPECTED_INDEXES = [
  "formfav_entries_horse_name_trgm",
  "formfav_horses_horse_name_trgm",
  "horse_career_starts_horse_name_trgm",
  "racing_horses_name_trgm",
  "stayblz_horses_horse_name_trgm",
];

const CHECK_SQL = `
SELECT item, detail
FROM (
  SELECT 'extension' AS item, extname AS detail
  FROM pg_extension
  WHERE extname = 'pg_trgm'
  UNION ALL
  SELECT 'index', indexname
  FROM pg_indexes
  WHERE schemaname = 'public'
    AND indexname IN (
      'stayblz_horses_horse_name_trgm',
      'formfav_entries_horse_name_trgm',
      'formfav_horses_horse_name_trgm',
      'horse_career_starts_horse_name_trgm',
      'racing_horses_name_trgm'
    )
) checks
ORDER BY item, detail
`.trim();

function assertMigration(file) {
  if (path.basename(file) !== MIGRATION) {
    throw new Error("This script only applies " + MIGRATION + ".");
  }
  if (!fs.existsSync(file)) throw new Error("SQL file is missing: " + MIGRATION);
}

function assertChecks(rows) {
  const extension = rows.filter((row) => row.item === "extension").map((row) => String(row.detail));
  const indexes = rows.filter((row) => row.item === "index").map((row) => String(row.detail)).sort();
  if (extension.join(",") !== "pg_trgm") throw new Error("Expected pg_trgm to be installed.");
  if (indexes.join(",") !== EXPECTED_INDEXES.join(",")) throw new Error("Expected trigram search indexes are missing.");
}

async function inspect(client, log = console.log, label = "Search trigram schema") {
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

async function run(file, client, log = console.log) {
  assertMigration(file);
  await inspect(client, log, "Search trigram schema before");
  const statements = statementsOf(fs.readFileSync(file, "utf8"));
  for (const statement of statements) {
    try {
      await client.query(statement);
    } catch (error) {
      const failed = new Error("Migration failed: " + MIGRATION);
      failed.sqlError = error;
      throw failed;
    }
  }
  log("Applied " + MIGRATION);
  let check;
  try {
    check = await client.query(CHECK_SQL);
  } catch (error) {
    const failed = new Error("Search trigram schema check failed.");
    failed.sqlError = error;
    throw failed;
  }
  const rows = check && Array.isArray(check.rows) ? check.rows : [];
  assertChecks(rows);
  log("Search trigram schema after:");
  for (const row of rows) log(String(row.item) + " " + String(row.detail));
  return rows;
}

async function main(env = process.env, files = process.argv.slice(2)) {
  const url = env.DATABASE_URL == null ? "" : String(env.DATABASE_URL).trim();
  if (!url) {
    throw new Error("DATABASE_URL is not set in the server .env. This workflow does not invent a connection.");
  }
  if (files.length !== 1) throw new Error("This script only applies " + MIGRATION + ".");
  assertMigration(files[0]);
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
  config.application_name = "stayblz-search-name-trgm-db";
  const secret = typeof config.password === "string" ? config.password : "";
  const client = new Client(config);
  client.on("error", () => {});
  let connected = false;
  try {
    await client.connect();
    connected = true;
    await run(files[0], client);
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
  EXPECTED_INDEXES,
  MIGRATION,
  assertChecks,
  assertMigration,
  run,
};
