// Applies the foaling recip SQL migration with Node's pg driver.
// apply: 202701070001_repro_foaling_recips.sql
// rollback: 202701070001_repro_foaling_recips.down.sql
// The workflow copies this file, the SQL splitter, the SQL files, and a private node_modules/pg.
// It does not install system packages and it does not print DATABASE_URL.
"use strict";

const fs = require("fs");
const path = require("path");
const { connectionConfig, formatError, statementsOf } = require("./apply-claim-game-sql.cjs");

const APPLY = ["202701070001_repro_foaling_recips.sql"];
const ROLLBACK = ["202701070001_repro_foaling_recips.down.sql"];
const FUNCTIONS = ["repro_check_in_foaling_recip"];
const KEPT = ["repro_bill_boarding_stay"];
const COLUMNS = ["donor_mare_name", "transfer_date"];

const CHECK_SQL = `
SELECT 'function:' || p.proname AS detail
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname IN (
    'repro_check_in_foaling_recip',
    'repro_bill_boarding_stay'
  )
UNION ALL
SELECT 'column:' || column_name AS detail
FROM information_schema.columns
WHERE table_schema = 'public'
  AND table_name = 'repro_pregnancies'
  AND column_name IN ('donor_mare_name', 'transfer_date')
ORDER BY 1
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
    if (!names.has("function:" + kept)) throw new Error("Expected " + kept + " to stay.");
  }
  if (direction === "apply") {
    for (const name of FUNCTIONS) {
      if (!names.has("function:" + name)) throw new Error("Expected the foaling recip check-in function.");
    }
    for (const name of COLUMNS) {
      if (!names.has("column:" + name)) throw new Error("Expected pregnancy column " + name + ".");
    }
  } else {
    for (const name of FUNCTIONS) {
      if (names.has("function:" + name)) throw new Error("Expected the foaling recip check-in function to be gone.");
    }
    for (const name of COLUMNS) {
      if (names.has("column:" + name)) throw new Error("Expected pregnancy column " + name + " to be gone.");
    }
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
  log("Foaling recip schema:");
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
  config.application_name = "stayblz-foaling-recip-db";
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

module.exports = { APPLY, ROLLBACK, CHECK_SQL, FUNCTIONS, KEPT, COLUMNS, assertChecks, assertFiles, filesFor, run };
