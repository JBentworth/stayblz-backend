// Applies the Stayblz Racing Challenge SQL migrations with Node's pg driver.
// apply: files listed in APPLY, in order.
// rollback: the matching .down.sql files in reverse.
// The workflow copies this file, the SQL splitter, the SQL files, and a private node_modules/pg.
// It does not install system packages and it does not print DATABASE_URL.
"use strict";

const fs = require("fs");
const path = require("path");
const { connectionConfig, formatError, statementsOf } = require("./apply-claim-game-sql.cjs");

const APPLY = [
  "202612300001_supreme_q_challenge.sql",
  "202612300002_supreme_q_challenge_payments.sql",
  "202612300003_challenge_ownership_compliance.sql",
  "202612300004_challenge_esign_w9.sql",
  "202612300005_challenge_breeds.sql",
  "202612300006_challenge_waves_swaps_activity.sql",
];
const ROLLBACK = [
  "202612300006_challenge_waves_swaps_activity.down.sql",
  "202612300005_challenge_breeds.down.sql",
  "202612300004_challenge_esign_w9.down.sql",
  "202612300003_challenge_ownership_compliance.down.sql",
  "202612300002_supreme_q_challenge_payments.down.sql",
  "202612300001_supreme_q_challenge.down.sql",
];
const TABLES = [
  "challenge_activity_events",
  "challenge_config",
  "challenge_connect_accounts",
  "challenge_disbursements",
  "challenge_esign_envelopes",
  "challenge_fee_ledger",
  "challenge_nominations",
  "challenge_ownership_verifications",
  "challenge_payments",
  "challenge_quarter_locks",
  "challenge_quarterly_payouts",
  "challenge_race_results",
  "challenge_rank_snapshots",
  "challenge_signatures",
  "challenge_slot_waitlist",
  "challenge_stallion_slots",
  "challenge_stripe_events",
  "challenge_sync_runs",
  "challenge_w9_submissions",
];

const CHECK_SQL = `
SELECT table_name
FROM information_schema.tables
WHERE table_schema = 'public'
  AND table_name IN (
    'challenge_config',
    'challenge_connect_accounts',
    'challenge_disbursements',
    'challenge_esign_envelopes',
    'challenge_fee_ledger',
    'challenge_nominations',
    'challenge_ownership_verifications',
    'challenge_payments',
    'challenge_quarter_locks',
    'challenge_quarterly_payouts',
    'challenge_race_results',
    'challenge_rank_snapshots',
    'challenge_signatures',
    'challenge_slot_waitlist',
    'challenge_stallion_slots',
    'challenge_stripe_events',
    'challenge_sync_runs',
    'challenge_w9_submissions',
    'challenge_activity_events'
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
    if (tables.join(",") !== TABLES.join(",")) throw new Error("Expected the Challenge tables.");
  } else if (tables.length !== 0) {
    throw new Error("Expected the Challenge tables to be gone.");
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
  log("Challenge migration schema:");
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
  config.application_name = "stayblz-challenge-migrations-db";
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
