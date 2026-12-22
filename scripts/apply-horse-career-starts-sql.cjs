// Applies the horse career-start SQL files with Node's pg driver.
// The workflow copies this file, the SQL splitter it uses, and a private node_modules/pg onto the server.
// It does not install system packages and it does not print DATABASE_URL.
"use strict";

const fs = require("fs");
const path = require("path");
const { connectionConfig, formatError, statementsOf } = require("./apply-claim-game-sql.cjs");

const MIGRATIONS = [
  "202612290010_horse_career_starts.sql",
  "202612290011_horse_career_gemini.sql",
];

const CHECK_SQL = `
SELECT item, detail
FROM (
  SELECT 'table' AS item, table_name AS detail
  FROM information_schema.tables
  WHERE table_schema = 'public'
    AND table_name IN (
      'horse_career_starts',
      'horse_career_sync_state',
      'horse_career_gemini_state',
      'horse_career_gemini_lookups'
    )
  UNION ALL
  SELECT 'index', indexname
  FROM pg_indexes
  WHERE schemaname = 'public'
    AND indexname IN (
      'horse_career_starts_horse_date',
      'horse_career_starts_source_url',
      'horse_career_gemini_lookups_user',
      'horse_career_gemini_lookups_created'
    )
  UNION ALL
  SELECT 'column', column_name
  FROM information_schema.columns
  WHERE table_schema = 'public'
    AND table_name = 'horse_career_starts'
    AND column_name IN ('speed_figure', 'purse_amount', 'claiming_price')
  UNION ALL
  SELECT 'count', 'horse_career_starts=' || count(*)::text FROM public.horse_career_starts
  UNION ALL
  SELECT 'count', 'horse_career_sync_state=' || count(*)::text FROM public.horse_career_sync_state
  UNION ALL
  SELECT 'count', 'horse_career_gemini_state=' || count(*)::text FROM public.horse_career_gemini_state
  UNION ALL
  SELECT 'count', 'horse_career_gemini_lookups=' || count(*)::text FROM public.horse_career_gemini_lookups
) checks
ORDER BY item, detail
`.trim();

const REQUIRED_TABLES = [
  "horse_career_gemini_lookups",
  "horse_career_gemini_state",
  "horse_career_starts",
  "horse_career_sync_state",
];
const REQUIRED_INDEXES = [
  "horse_career_gemini_lookups_created",
  "horse_career_gemini_lookups_user",
  "horse_career_starts_horse_date",
  "horse_career_starts_source_url",
];
const REQUIRED_COLUMNS = ["claiming_price", "purse_amount", "speed_figure"];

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
  const tables = rows.filter((row) => row.item === "table").map((row) => String(row.detail)).sort();
  const indexes = rows.filter((row) => row.item === "index").map((row) => String(row.detail)).sort();
  const columns = rows.filter((row) => row.item === "column").map((row) => String(row.detail)).sort();
  const counts = rows.filter((row) => row.item === "count").map((row) => String(row.detail));
  if (tables.join(",") !== REQUIRED_TABLES.join(",")) {
    throw new Error("Expected career history tables: " + REQUIRED_TABLES.join(", ") + ".");
  }
  if (indexes.join(",") !== REQUIRED_INDEXES.join(",")) {
    throw new Error("Expected career history indexes: " + REQUIRED_INDEXES.join(", ") + ".");
  }
  if (columns.join(",") !== REQUIRED_COLUMNS.join(",")) {
    throw new Error("Expected career start columns: " + REQUIRED_COLUMNS.join(", ") + ".");
  }
  if (counts.length !== 4) {
    throw new Error("Expected row counts for the four career history tables.");
  }
}

async function run(files, client, log = console.log) {
  assertMigrations(files);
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
    const failed = new Error("Career history table check failed.");
    failed.sqlError = error;
    throw failed;
  }
  const rows = check && Array.isArray(check.rows) ? check.rows : [];
  assertChecks(rows);
  log("Career history schema:");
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
  config.application_name = "stayblz-horse-career-db";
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
  MIGRATIONS,
  REQUIRED_COLUMNS,
  REQUIRED_INDEXES,
  REQUIRED_TABLES,
  assertChecks,
  assertMigrations,
  run,
};
