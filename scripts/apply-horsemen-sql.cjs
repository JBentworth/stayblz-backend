// Applies the Horsemen's Hub SQL migration with Node's pg driver.
// apply: 202701080004_horsemen_hub.sql, then 202701080005_horsemen_associations.sql
// rollback: 202701080005_horsemen_associations.down.sql, then 202701080004_horsemen_hub.down.sql
"use strict";

const fs = require("fs");
const path = require("path");
const { connectionConfig, formatError, statementsOf } = require("./apply-claim-game-sql.cjs");

const APPLY = ["202701080004_horsemen_hub.sql", "202701080005_horsemen_associations.sql"];
const ROLLBACK = ["202701080005_horsemen_associations.down.sql", "202701080004_horsemen_hub.down.sql"];
const TABLES = [
  "horsemen_dues_payments",
  "horsemen_group_events",
  "horsemen_group_members",
  "horsemen_group_poll_options",
  "horsemen_group_poll_votes",
  "horsemen_group_polls",
  "horsemen_group_posts",
  "horsemen_groups",
  "horsemen_horse_listings",
];
const INDEXES = [
  "horsemen_group_events_group_idx",
  "horsemen_group_members_account_idx",
  "horsemen_group_posts_group_idx",
  "horsemen_groups_discover_idx",
  "horsemen_groups_region_idx",
  "horsemen_horse_listings_region_idx",
];

const CHECK_SQL = `
SELECT 'table ' || table_name AS detail
FROM information_schema.tables
WHERE table_schema = 'public' AND table_name LIKE 'horsemen_%'
UNION ALL
SELECT 'index ' || indexname AS detail
FROM pg_indexes
WHERE schemaname = 'public'
  AND indexname LIKE 'horsemen_%'
ORDER BY detail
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
  const details = rows.map((row) => String(row.detail));
  const tables = details.filter((d) => d.startsWith("table ")).map((d) => d.slice(6)).sort();
  const indexes = details.filter((d) => d.startsWith("index ")).map((d) => d.slice(6)).sort();
  if (direction === "apply") {
    if (tables.join(",") !== TABLES.join(",")) throw new Error("Expected the Horsemen's Hub tables.");
    if (indexes.join(",") !== INDEXES.join(",")) throw new Error("Expected the Horsemen's Hub indexes.");
  } else if (tables.length !== 0 || indexes.length !== 0) {
    throw new Error("Expected the Horsemen's Hub tables and indexes to be gone.");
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
  log("Horsemen hub schema:");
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
  config.application_name = "stayblz-horsemen-db";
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

module.exports = { APPLY, ROLLBACK, CHECK_SQL, INDEXES, TABLES, assertChecks, assertFiles, filesFor, run };
