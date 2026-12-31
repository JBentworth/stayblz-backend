// Applies the invoice send without payments SQL migration with Node's pg driver.
// apply: 202701080009_invoice_send_without_payments.sql
"use strict";

const fs = require("fs");
const path = require("path");
const { connectionConfig, formatError, statementsOf } = require("./apply-claim-game-sql.cjs");

const APPLY = ["202701080009_invoice_send_without_payments.sql"];

const CHECK_SQL = `
SELECT pg_get_functiondef(p.oid) AS detail
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname = 'billing_invoice_send'
`.trim();

function filesFor(direction) {
  if (direction === "apply") return APPLY;
  throw new Error("Direction must be apply.");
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

function assertChecks(rows) {
  const detail = rows.map((row) => String(row.detail || "")).join("\n");
  if (!detail.includes("has_merchant")) throw new Error("Expected billing_invoice_send to allow a missing merchant.");
  if (detail.includes("payments_not_set_up")) throw new Error("Expected billing_invoice_send to stop requiring payment setup.");
}

function sendReady(rows) {
  try {
    assertChecks(rows);
    return true;
  } catch {
    return false;
  }
}

async function run(direction, files, client, log = console.log) {
  assertFiles(direction, files);
  const before = await client.query(CHECK_SQL);
  const beforeRows = before && Array.isArray(before.rows) ? before.rows : [];
  if (sendReady(beforeRows)) {
    log("Invoice send already allows a missing merchant. Skipping apply.");
    log("Invoice send function:");
    for (const row of beforeRows) log(String(row.detail));
    return beforeRows;
  }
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
  const check = await client.query(CHECK_SQL);
  const rows = check && Array.isArray(check.rows) ? check.rows : [];
  assertChecks(rows);
  log("Invoice send function:");
  for (const row of rows) log(String(row.detail));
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
  config.application_name = "stayblz-invoice-send-without-payments-db";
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

module.exports = { APPLY, CHECK_SQL, assertChecks, assertFiles, filesFor, sendReady, run };
