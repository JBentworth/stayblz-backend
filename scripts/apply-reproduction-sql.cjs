// Applies the reproduction SQL migrations with Node's pg driver.
// apply: 202612310001, 202612310006, 202612310010 alert recipients, 202612310011 cameras, then 202701010002 boarding stays
// rollback: boarding stays down, cameras down, alert recipients down, hybrid down, then reproduction down
// The workflow copies this file, the SQL splitter, the SQL files, and a private node_modules/pg.
// It does not install system packages and it does not print DATABASE_URL.
"use strict";

const fs = require("fs");
const path = require("path");
const { connectionConfig, formatError, statementsOf } = require("./apply-claim-game-sql.cjs");

const APPLY = ["202612310001_reproduction.sql", "202612310006_reproduction_hybrid.sql", "202612310010_repro_alert_recipients.sql", "202612310011_repro_foaling_cameras.sql", "202701010002_repro_boarding_stays.sql"];
const ROLLBACK = ["202701010002_repro_boarding_stays.down.sql", "202612310011_repro_foaling_cameras.down.sql", "202612310010_repro_alert_recipients.down.sql", "202612310006_reproduction_hybrid.down.sql", "202612310001_reproduction.down.sql"];
const TABLES = [
  "repro_alert_deliveries",
  "repro_alert_recipients",
  "repro_boarding_stays",
  "repro_camera_ai_events",
  "repro_client_shares",
  "repro_cycles",
  "repro_embryo_transfers",
  "repro_foal_watch_logs",
  "repro_foaling_cameras",
  "repro_foaling_records",
  "repro_frozen_embryos",
  "repro_icsi_sessions",
  "repro_mare_checks",
  "repro_mares",
  "repro_pregnancies",
  "repro_reminders",
  "repro_ultrasound_media",
];

const CHECK_SQL = `
SELECT table_name
FROM information_schema.tables
WHERE table_schema = 'public'
  AND table_name IN (
    'repro_alert_deliveries',
    'repro_alert_recipients',
    'repro_boarding_stays',
    'repro_camera_ai_events',
    'repro_client_shares',
    'repro_cycles',
    'repro_embryo_transfers',
    'repro_foal_watch_logs',
    'repro_foaling_cameras',
    'repro_foaling_records',
    'repro_frozen_embryos',
    'repro_icsi_sessions',
    'repro_mare_checks',
    'repro_mares',
    'repro_pregnancies',
    'repro_reminders',
    'repro_ultrasound_media'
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
    if (tables.join(",") !== TABLES.join(",")) throw new Error("Expected the reproduction tables.");
  } else if (tables.length !== 0) {
    throw new Error("Expected the reproduction tables to be gone.");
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
  log("Reproduction schema:");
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
  config.application_name = "stayblz-reproduction-db";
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
