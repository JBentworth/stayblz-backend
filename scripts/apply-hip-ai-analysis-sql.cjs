// Applies migrations/202612290003_hip_ai_analysis.sql with Node's pg driver.
// The workflow copies this file, the SQL splitter it uses, and a private node_modules/pg onto the server.
// It does not install system packages and it does not print DATABASE_URL.
"use strict";

const fs = require("fs");
const path = require("path");
const { connectionConfig, formatError, statementsOf } = require("./apply-claim-game-sql.cjs");

const MIGRATION = "202612290003_hip_ai_analysis.sql";

const CHECK_SQL = `
SELECT column_name
FROM information_schema.columns
WHERE table_schema = 'public'
  AND table_name = 'hip_ai_analysis'
ORDER BY column_name
`.trim();

const REQUIRED_COLUMNS = ["cache_key", "created_at", "expires_at", "hip", "hip_id", "model", "payload", "sale_id"];

function assertMigration(file) {
  if (path.basename(file) !== MIGRATION) {
    throw new Error("This script only applies " + MIGRATION + ".");
  }
  if (!fs.existsSync(file)) throw new Error("SQL file is missing: " + MIGRATION);
}

function assertChecks(rows) {
  const columns = rows.map((row) => String(row.column_name)).sort();
  if (columns.join(",") !== REQUIRED_COLUMNS.join(",")) {
    throw new Error("Expected hip_ai_analysis columns: " + REQUIRED_COLUMNS.join(", ") + ".");
  }
}

async function run(file, client, log = console.log) {
  assertMigration(file);
  const statements = statementsOf(fs.readFileSync(file, "utf8"));
  for (const statement of statements) {
    try {
      await client.query(statement);
    } catch (error) {
      const failed = new Error("Migration failed: " + MIGRATION);
      failed.sqlError = error;
      throw failed;
    }
  }
  log("Applied " + MIGRATION);
  let check;
  try {
    check = await client.query(CHECK_SQL);
  } catch (error) {
    const failed = new Error("Hip analysis cache table check failed.");
    failed.sqlError = error;
    throw failed;
  }
  const rows = check && Array.isArray(check.rows) ? check.rows : [];
  assertChecks(rows);
  log("hip_ai_analysis columns: " + rows.map((row) => row.column_name).join(", "));
  return rows;
}

async function main(env = process.env, files = process.argv.slice(2)) {
  const url = env.DATABASE_URL == null ? "" : String(env.DATABASE_URL).trim();
  if (!url) {
    throw new Error("DATABASE_URL is not set in the server .env. This workflow does not invent a connection.");
  }
  if (files.length !== 1) throw new Error("This script only applies " + MIGRATION + ".");
  assertMigration(files[0]);
  let Client;
  try {
    Client = require("pg").Client;
  } catch {
    throw new Error("Node's pg module is not available next to this script. This run does not install system packages.");
  }
  let config;
  try {
    config = connectionConfig(url);
  } catch (error) {
    if (error && error.code === "MODULE_NOT_FOUND") {
      throw new Error("Node's pg module is not available next to this script. This run does not install system packages.");
    }
    throw new Error("DATABASE_URL could not be read as a Postgres connection string.");
  }
  config.application_name = "stayblz-hip-ai-db";
  const secret = typeof config.password === "string" ? config.password : "";
  const client = new Client(config);
  client.on("error", () => {});
  let connected = false;
  try {
    await client.connect();
    connected = true;
    await run(files[0], client);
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

module.exports = {
  CHECK_SQL,
  MIGRATION,
  REQUIRED_COLUMNS,
  assertChecks,
  assertMigration,
  run,
};
