// Applies the pay-link preview migrations with Node's pg driver.
// apply: 202701010006, then 202701010007.
// rollback: 202701010007.down, then 202701010006.down.
// The workflow copies this file, the SQL splitter, the four SQL files, and a private node_modules/pg.
// It does not install system packages and it does not print DATABASE_URL.
"use strict";

const fs = require("fs");
const path = require("path");
const { connectionConfig, formatError, statementsOf } = require("./apply-claim-game-sql.cjs");

const APPLY = ["202701010006_short_pay_links.sql", "202701010007_pay_preview_message.sql"];
const ROLLBACK = ["202701010007_pay_preview_message.down.sql", "202701010006_short_pay_links.down.sql"];

const CHECK_SQL = `
SELECT item, detail
FROM (
  SELECT 'column' AS item, table_name || '.' || column_name AS detail
  FROM information_schema.columns
  WHERE table_schema = 'public'
    AND table_name = 'billing_merchants'
    AND column_name = 'pay_preview_message'
  UNION ALL
  SELECT DISTINCT 'function', p.proname
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.proname IN ('billing_by_token', 'billing_invoice_send', 'billing_pay_preview', 'billing_pay_token_ok', 'billing_new_pay_token')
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
  const functions = [...new Set(rows.filter((row) => row.item === "function").map((row) => String(row.detail)))].sort();
  if (!functions.includes("billing_by_token")) throw new Error("Expected billing_by_token.");
  if (!functions.includes("billing_invoice_send")) throw new Error("Expected billing_invoice_send to stay in place.");
  if (direction === "apply") {
    const wantFunctions = ["billing_by_token", "billing_invoice_send", "billing_new_pay_token", "billing_pay_preview", "billing_pay_token_ok"];
    if (functions.join(",") !== wantFunctions.join(",")) throw new Error("Expected the short pay-link functions.");
    if (columns.join(",") !== "billing_merchants.pay_preview_message") throw new Error("Expected the preview message column.");
  } else {
    if (functions.includes("billing_pay_preview") || functions.includes("billing_pay_token_ok") || functions.includes("billing_new_pay_token"))
      throw new Error("Expected the short pay-link functions to be gone.");
    if (columns.length !== 0) throw new Error("Expected the preview message column to be gone.");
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
  log("Pay-link preview schema:");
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
  config.application_name = "stayblz-pay-link-preview-db";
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
