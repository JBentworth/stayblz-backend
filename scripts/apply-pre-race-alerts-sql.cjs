// Applies the pre-race alerts SQL migration with Node's pg driver.
// apply: 202612300008_pre_race_alerts.sql
// rollback: 202612300008_pre_race_alerts.down.sql
// The workflow copies this file, the SQL splitter, the SQL files, and a private node_modules/pg.
// It does not install system packages and it does not print DATABASE_URL.
"use strict";

const fs = require("fs");
const path = require("path");
const { connectionConfig, formatError, statementsOf } = require("./apply-claim-game-sql.cjs");

const APPLY = ["202612300008_pre_race_alerts.sql"];
const ROLLBACK = ["202612300008_pre_race_alerts.down.sql"];
const TABLES = ["pre_race_broadcast_receipts"];
const KINDS = ["pre_race_community", "pre_race_followed"];

const CHECK_SQL = `
SELECT item, detail FROM (
  SELECT 'table' AS item, table_name AS detail
  FROM information_schema.tables
  WHERE table_schema = 'public' AND table_name = 'pre_race_broadcast_receipts'
  UNION ALL
  SELECT 'kind', kind
  FROM public.notification_kinds
  WHERE kind IN ('pre_race_followed', 'pre_race_community')
  UNION ALL
  SELECT 'function', p.proname
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public' AND p.proname = 'pre_race_broadcast_claim'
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
  const tables = rows.filter((row) => row.item === "table").map((row) => String(row.detail)).sort();
  const kinds = rows.filter((row) => row.item === "kind").map((row) => String(row.detail)).sort();
  const functions = rows.filter((row) => row.item === "function").map((row) => String(row.detail)).sort();
  if (direction === "apply") {
    if (tables.join(",") !== TABLES.join(",")) throw new Error("Expected the pre-race broadcast receipts table.");
    if (kinds.join(",") !== KINDS.join(",")) throw new Error("Expected the pre-race notification kinds.");
    if (functions.join(",") !== "pre_race_broadcast_claim") throw new Error("Expected pre_race_broadcast_claim.");
  } else {
    if (tables.length !== 0) throw new Error("Expected the pre-race broadcast receipts table to be gone.");
    if (kinds.length !== 0) throw new Error("Expected the pre-race notification kinds to be gone.");
    if (functions.length !== 0) throw new Error("Expected pre_race_broadcast_claim to be gone.");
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
  log("Pre-race alerts schema:");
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
  config.application_name = "stayblz-pre-race-alerts-db";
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

module.exports = { APPLY, ROLLBACK, CHECK_SQL, TABLES, KINDS, assertChecks, assertFiles, filesFor, run };
