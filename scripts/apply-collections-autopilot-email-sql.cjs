// Applies the collections autopilot email migration with Node's pg driver.
// apply: 202701070001_collections_autopilot_email.sql
// rollback: 202701070001_collections_autopilot_email.down.sql
// The workflow copies this file, the SQL splitter, the two SQL files, and a private node_modules/pg.
// It does not install system packages and it does not print DATABASE_URL.
"use strict";

const fs = require("fs");
const path = require("path");
const { connectionConfig, formatError, statementsOf } = require("./apply-claim-game-sql.cjs");

const APPLY = ["202701070001_collections_autopilot_email.sql"];
const ROLLBACK = ["202701070001_collections_autopilot_email.down.sql"];

const CHECK_SQL = `
SELECT item, detail
FROM (
  SELECT 'column' AS item, table_name || '.' || column_name AS detail
  FROM information_schema.columns
  WHERE table_schema = 'public'
    AND table_name = 'billing_collection_settings'
    AND column_name IN ('email_opt_in', 'email_opt_in_by', 'email_opt_in_at')
  UNION ALL
  SELECT 'table', table_name
  FROM information_schema.tables
  WHERE table_schema = 'public'
    AND table_name = 'billing_collection_autopilot_claims'
) checks
ORDER BY item, detail
`.trim();

function filesFor(direction) {
  if (direction === "apply") return APPLY;
  if (direction === "rollback") return ROLLBACK;
  throw new Error("Direction must be apply or rollback.");
}

function assertFiles(direction, files) {
  const expected = filesFor(direction);
  const names = files.map((file) => path.basename(file));
  if (names.join(",") !== expected.join(",")) {
    throw new Error("This script runs " + expected.join(", ") + ".");
  }
  for (const file of files) {
    if (!fs.existsSync(file)) throw new Error("SQL file is missing: " + path.basename(file));
  }
}

function assertChecks(direction, rows) {
  const columns = rows.filter((row) => row.item === "column").map((row) => String(row.detail)).sort();
  const tables = rows.filter((row) => row.item === "table").map((row) => String(row.detail));
  if (direction === "apply") {
    if (columns.join(",") !== "billing_collection_settings.email_opt_in,billing_collection_settings.email_opt_in_at,billing_collection_settings.email_opt_in_by") {
      throw new Error("Expected the autopilot email opt-in columns.");
    }
    if (!tables.includes("billing_collection_autopilot_claims")) throw new Error("Expected the autopilot send claim table.");
  } else {
    if (columns.length !== 0) throw new Error("Expected the autopilot email opt-in columns to be gone.");
    if (tables.length !== 0) throw new Error("Expected the autopilot send claim table to be gone.");
  }
}

async function run(direction, files, client, log = console.log) {
  assertFiles(direction, files);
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
    log((direction === "apply" ? "Applied " : "Rolled back ") + path.basename(file));
  }
  const check = await client.query(CHECK_SQL);
  const rows = check && Array.isArray(check.rows) ? check.rows : [];
  assertChecks(direction, rows);
  log("Collections autopilot email schema:");
  for (const row of rows) log(String(row.item) + " " + String(row.detail));
  return rows;
}

async function main(env = process.env, argv = process.argv.slice(2)) {
  const url = env.DATABASE_URL == null ? "" : String(env.DATABASE_URL).trim();
  if (!url) throw new Error("DATABASE_URL is not set in the server .env. This workflow does not invent a connection.");
  const direction = argv[0];
  const files = argv.slice(1);
  assertFiles(direction, files);
  let Client;
  try {
    Client = require("pg").Client;
  } catch {
    throw new Error("Node's pg module is not available next to this script. This run does not install system packages.");
  }
  const config = connectionConfig(url);
  config.application_name = "stayblz-collections-autopilot-email-db";
  const secret = typeof config.password === "string" ? config.password : "";
  const client = new Client(config);
  client.on("error", () => {});
  let connected = false;
  try {
    await client.connect();
    connected = true;
    await run(direction, files, client);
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

module.exports = { APPLY, ROLLBACK, CHECK_SQL, assertChecks, assertFiles, filesFor, run };
