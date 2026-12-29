// Applies the paper-ticket coach SQL migrations with Node's pg driver.
// apply: 202701040001 then 202701040002
// rollback: 202701040002.down then 202701040001.down
// The workflow copies this file, the SQL splitter, the SQL files, and a private node_modules/pg.
// It does not install system packages and it does not print DATABASE_URL.
"use strict";

const fs = require("fs");
const path = require("path");
const { connectionConfig, formatError, statementsOf } = require("./apply-claim-game-sql.cjs");

const APPLY = ["202701040001_paper_ticket_coach.sql", "202701040002_racing_fan_persona.sql"];
const ROLLBACK = ["202701040002_racing_fan_persona.down.sql", "202701040001_paper_ticket_coach.down.sql"];
const TABLES = [
  "onboarding_personas",
  "paper_ticket_acks",
  "paper_ticket_ai_logs",
  "paper_ticket_bankrolls",
  "paper_tickets",
];
const INDEXES = [
  "paper_ticket_ai_logs_open_idx",
  "paper_ticket_ai_logs_user_created_idx",
  "paper_tickets_open_idx",
  "paper_tickets_user_created_idx",
];

const CHECK_SQL = `
SELECT 'table ' || table_name AS detail
FROM information_schema.tables
WHERE table_schema = 'public' AND table_name IN (
  'onboarding_personas',
  'paper_ticket_acks',
  'paper_ticket_ai_logs',
  'paper_ticket_bankrolls',
  'paper_tickets'
)
UNION ALL
SELECT 'index ' || indexname AS detail
FROM pg_indexes
WHERE schemaname = 'public'
  AND indexname IN (
    'paper_ticket_ai_logs_open_idx',
    'paper_ticket_ai_logs_user_created_idx',
    'paper_tickets_open_idx',
    'paper_tickets_user_created_idx'
  )
UNION ALL
SELECT 'role racing_fan' AS detail
WHERE 'racing_fan' = any (public.stayblz_community_roles())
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
  const role = details.includes("role racing_fan");
  if (direction === "apply") {
    if (tables.join(",") !== TABLES.join(",")) throw new Error("Expected the paper-ticket and Racing Fan tables.");
    if (indexes.join(",") !== INDEXES.join(",")) throw new Error("Expected the paper-ticket indexes.");
    if (!role) throw new Error("Expected racing_fan on stayblz_community_roles.");
  } else if (tables.length !== 0 || indexes.length !== 0 || role) {
    throw new Error("Expected the paper-ticket tables, indexes, and racing_fan role to be gone.");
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
  log("Paper-ticket coach schema:");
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
  config.application_name = "stayblz-paper-ticket-db";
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
