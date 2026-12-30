// Applies the barn texting migrations with Node's pg driver.
// apply: 202701010008, then 202701010009, then 202701010010.
// rollback: 010.down, then 009.down, then 008.down.
// The workflow copies this file, the SQL splitter, the SQL files, and a private node_modules/pg.
// It does not install system packages and it does not print DATABASE_URL.
"use strict";

const fs = require("fs");
const path = require("path");
const { connectionConfig, formatError, statementsOf } = require("./apply-claim-game-sql.cjs");

const APPLY = [
  "202701010008_barn_sms_setup.sql",
  "202701010009_barn_sms_registration.sql",
  "202701010010_barn_sms_review.sql",
];
const ROLLBACK = [
  "202701010010_barn_sms_review.down.sql",
  "202701010009_barn_sms_registration.down.sql",
  "202701010008_barn_sms_setup.down.sql",
];

const CHECK_SQL = `
SELECT item, detail
FROM (
  SELECT 'table' AS item, table_name AS detail
  FROM information_schema.tables
  WHERE table_schema = 'public'
    AND table_name IN ('barn_sms_registrations', 'barn_sms_consents', 'barn_sms_opt_in_links', 'sms_number_purchases')
  UNION ALL
  SELECT 'rls', c.relname
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname IN ('barn_sms_registrations', 'barn_sms_consents', 'barn_sms_opt_in_links', 'sms_number_purchases')
    AND c.relrowsecurity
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
  const rls = rows.filter((row) => row.item === "rls").map((row) => String(row.detail)).sort();
  const want = ["barn_sms_consents", "barn_sms_opt_in_links", "barn_sms_registrations", "sms_number_purchases"];
  if (direction === "apply") {
    if (tables.join(",") !== want.join(",")) throw new Error("Expected the barn texting tables.");
    if (rls.join(",") !== want.join(",")) throw new Error("Expected row level security on the barn texting tables.");
  } else if (tables.length !== 0) {
    throw new Error("Expected the barn texting tables to be gone.");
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
  log("Barn texting schema:");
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
  config.application_name = "stayblz-barn-sms-db";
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
