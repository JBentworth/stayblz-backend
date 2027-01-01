// Applies the barn purse ledger SQL files with Node's pg driver.
// apply: 202701080005 then 202701080006.
// rollback: 006.down then 005.down.
"use strict";

const fs = require("fs");
const path = require("path");
const { connectionConfig, formatError, statementsOf } = require("./apply-claim-game-sql.cjs");

const APPLY = ["202701080005_barn_purse_ledger.sql", "202701080006_barn_purse_credits.sql"];
const ROLLBACK = ["202701080006_barn_purse_credits.down.sql", "202701080005_barn_purse_ledger.down.sql"];

const CHECK_SQL = `
SELECT table_name
FROM information_schema.tables
WHERE table_schema = 'public'
  AND table_name IN ('barn_purse_settings', 'barn_purse_starts')
ORDER BY table_name
`.trim();

const COLUMN_SQL = `
SELECT column_name
FROM information_schema.columns
WHERE table_schema = 'public'
  AND table_name = 'barn_purse_starts'
  AND column_name = 'credited_charge_ids'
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

function assertChecks(direction, tables, columns) {
  const names = tables.map((row) => String(row.table_name)).sort();
  if (direction === "apply") {
    if (names.join(",") !== "barn_purse_settings,barn_purse_starts") throw new Error("Expected the purse ledger tables.");
    if (!columns.length) throw new Error("Expected barn_purse_starts.credited_charge_ids.");
  } else if (names.length !== 0) {
    throw new Error("Expected the purse ledger tables to be gone.");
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
  const tables = check && Array.isArray(check.rows) ? check.rows : [];
  const columnCheck = direction === "apply" ? await client.query(COLUMN_SQL) : { rows: [] };
  const columns = columnCheck && Array.isArray(columnCheck.rows) ? columnCheck.rows : [];
  assertChecks(direction, tables, columns);
  log("Purse ledger schema:");
  for (const row of tables) log(String(row.table_name));
  return tables;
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
  config.application_name = "stayblz-barn-purse-db";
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

module.exports = { APPLY, CHECK_SQL, COLUMN_SQL, ROLLBACK, assertChecks, assertFiles, filesFor, run };
