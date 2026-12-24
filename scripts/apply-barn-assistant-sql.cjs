// Applies the Anna SQL migrations with Node's pg driver.
// apply: files listed in APPLY, in order.
// rollback: the matching .down.sql files in reverse.
// The workflow copies this file, the SQL splitter, the SQL files, and a private node_modules/pg.
// It does not install system packages and it does not print DATABASE_URL.
"use strict";

const fs = require("fs");
const path = require("path");
const { connectionConfig, formatError, statementsOf } = require("./apply-claim-game-sql.cjs");

const APPLY = ["202612290021_barn_assistant.sql", "202612290022_barn_assistant_schedules.sql", "202612290023_barn_assistant_setup.sql", "202612290024_quickbooks_import.sql", "202612290025_barn_day_rates.sql", "202612290026_barn_passthrough.sql", "202612290027_barn_late_fees.sql", "202612290028_billing_authorizations.sql"];
const ROLLBACK = ["202612290028_billing_authorizations.down.sql", "202612290027_barn_late_fees.down.sql", "202612290026_barn_passthrough.down.sql", "202612290025_barn_day_rates.down.sql", "202612290024_quickbooks_import.down.sql", "202612290023_barn_assistant_setup.down.sql", "202612290022_barn_assistant_schedules.down.sql", "202612290021_barn_assistant.down.sql"];
const TABLES = [
  "barn_assistant_actions",
  "barn_assistant_audit",
  "barn_assistant_messages",
  "barn_assistant_setup",
  "barn_assistant_threads",
  "barn_assistant_usage",
  "barn_billing_schedules",
  "barn_day_rates",
  "barn_horse_status_events",
  "barn_late_fee_applied",
  "barn_late_fee_rules",
  "billing_charge_receipts",
  "quickbooks_connections",
  "quickbooks_import_batches",
  "quickbooks_import_rows",
  "quickbooks_oauth_states",
  "user_billing_consents",
];

const CHECK_SQL = `
SELECT table_name
FROM information_schema.tables
WHERE table_schema = 'public'
  AND table_name IN (
    'barn_assistant_actions',
    'barn_assistant_audit',
    'barn_assistant_messages',
    'barn_assistant_threads',
    'barn_assistant_usage',
    'barn_billing_schedules',
    'barn_assistant_setup',
    'barn_billing_schedules',
    'barn_day_rates',
    'barn_horse_status_events',
    'barn_late_fee_applied',
    'barn_late_fee_rules',
    'billing_charge_receipts',
    'quickbooks_connections',
    'quickbooks_import_batches',
    'quickbooks_import_rows',
    'quickbooks_oauth_states',
    'user_billing_consents'
  )
ORDER BY table_name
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
  const tables = rows.map((row) => String(row.table_name)).sort();
  if (direction === "apply") {
    if (tables.join(",") !== TABLES.join(",")) throw new Error("Expected the Anna assistant tables.");
  } else if (tables.length !== 0) {
    throw new Error("Expected the Anna assistant tables to be gone.");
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
  log("Anna migration schema:");
  for (const row of rows) log(String(row.table_name));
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
  config.application_name = "stayblz-barn-assistant-migrations-db";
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

module.exports = { APPLY, ROLLBACK, CHECK_SQL, TABLES, assertChecks, assertFiles, filesFor, run };
