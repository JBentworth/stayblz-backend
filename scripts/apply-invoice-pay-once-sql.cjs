// Applies the Barn Office invoice-pay-once SQL migration with Node's pg driver.
// apply: 202701070001_invoice_pay_once.sql
// rollback: 202701070001_invoice_pay_once.down.sql
// The workflow copies this file, the SQL splitter, the SQL files, and a private node_modules/pg.
// It does not install system packages and it does not print DATABASE_URL.
"use strict";

const fs = require("fs");
const path = require("path");
const { connectionConfig, formatError, statementsOf } = require("./apply-claim-game-sql.cjs");

const APPLY = ["202701070001_invoice_pay_once.sql"];
const ROLLBACK = ["202701070001_invoice_pay_once.down.sql"];
const FUNCTIONS = ["billing_pay_start", "billing_pay_finish"];
const KEPT = ["billing_invoice_save", "billing_pay_start_checked"];

const CHECK_SQL = `
SELECT p.proname AS detail,
       (p.prosrc LIKE '%invoice_already_paid%') AS pay_once
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname IN (
    'billing_invoice_save',
    'billing_pay_start',
    'billing_pay_finish',
    'billing_pay_start_checked'
  )
ORDER BY p.proname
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
  const names = new Set(rows.map((row) => String(row.detail)));
  for (const kept of KEPT) {
    if (!names.has(kept)) throw new Error("Expected " + kept + " to stay.");
  }
  for (const name of FUNCTIONS) {
    if (!names.has(name)) throw new Error("Expected " + name + " to stay.");
  }
  const start = rows.find((row) => String(row.detail) === "billing_pay_start");
  const finish = rows.find((row) => String(row.detail) === "billing_pay_finish");
  const applied = start && (start.pay_once === true || start.pay_once === "t");
  if (direction === "apply") {
    if (!applied) throw new Error("Expected billing_pay_start to refuse an already-paid invoice.");
    if (!(finish && String(finish.detail) === "billing_pay_finish")) throw new Error("Expected billing_pay_finish to stay.");
  } else if (applied) {
    throw new Error("Expected billing_pay_start to return to the previous already-paid refusal.");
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
  log("Invoice pay-once functions:");
  for (const row of rows) log("function " + String(row.detail));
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
  config.application_name = "stayblz-invoice-pay-once-db";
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

module.exports = { APPLY, ROLLBACK, CHECK_SQL, FUNCTIONS, KEPT, assertChecks, assertFiles, filesFor, run };
