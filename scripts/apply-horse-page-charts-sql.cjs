// Applies migrations/202612290014_horse_page_charts.sql with Node's pg driver.
// The workflow copies this file, the SQL splitter it uses, and a private node_modules/pg onto the server.
// It does not install system packages and it does not print DATABASE_URL.
"use strict";

const fs = require("fs");
const path = require("path");
const { connectionConfig, formatError, statementsOf } = require("./apply-claim-game-sql.cjs");

const MIGRATION = "202612290014_horse_page_charts.sql";

const CHECK_SQL = `
SELECT item, detail
FROM (
  SELECT 'table' AS item, table_name AS detail
  FROM information_schema.tables
  WHERE table_schema = 'public'
    AND table_name = 'horse_race_charts'
  UNION ALL
  SELECT 'index', indexname
  FROM pg_indexes
  WHERE schemaname = 'public'
    AND indexname = 'horse_race_charts_date'
  UNION ALL
  SELECT 'count', 'horse_race_charts=' || count(*)::text
  FROM public.horse_race_charts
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
  const tables = rows.filter((row) => row.item === "table").map((row) => String(row.detail));
  const indexes = rows.filter((row) => row.item === "index").map((row) => String(row.detail));
  const counts = rows.filter((row) => row.item === "count").map((row) => String(row.detail));
  if (tables.join(",") !== "horse_race_charts") throw new Error("Expected table horse_race_charts.");
  if (indexes.join(",") !== "horse_race_charts_date") throw new Error("Expected index horse_race_charts_date.");
  if (counts.length !== 1) throw new Error("Expected a row count for horse_race_charts.");
}

async function run(file, client, log = console.log) {
  assertMigration(file);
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
  const check = await client.query(CHECK_SQL);
  const rows = check && Array.isArray(check.rows) ? check.rows : [];
  assertChecks(rows);
  log("Horse page chart schema:");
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
  const config = connectionConfig(url);
  config.application_name = "stayblz-horse-page-charts-db";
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

module.exports = { CHECK_SQL, MIGRATION, assertChecks, assertMigration, run };
