// Applies the Claim Game black-type table with Node's pg driver.
// The workflow copies this file, the SQL splitter it uses, and a private node_modules/pg onto the server.
// It does not install system packages and it does not print DATABASE_URL.
"use strict";

const fs = require("fs");
const path = require("path");
const { connectionConfig, formatError, redact, statementsOf } = require("./apply-claim-game-sql.cjs");

const MIGRATIONS = ["202612280014_claim_game_horse_black_type.sql"];

const COUNT_SQL = `
SELECT
  count(*)::text AS total,
  count(*) FILTER (WHERE own_stakes_winner IS TRUE)::text AS own_stakes_winner_true,
  count(*) FILTER (WHERE own_stakes_winner IS FALSE)::text AS own_stakes_winner_false,
  count(*) FILTER (WHERE own_stakes_winner IS NULL)::text AS own_stakes_winner_unknown,
  count(*) FILTER (WHERE own_stakes_placed IS TRUE)::text AS own_stakes_placed_true,
  count(*) FILTER (WHERE own_stakes_placed IS FALSE)::text AS own_stakes_placed_false,
  count(*) FILTER (WHERE own_stakes_placed IS NULL)::text AS own_stakes_placed_unknown,
  count(*) FILTER (WHERE dam_stakes_winner IS TRUE)::text AS dam_stakes_winner_true,
  count(*) FILTER (WHERE dam_stakes_winner IS FALSE)::text AS dam_stakes_winner_false,
  count(*) FILTER (WHERE dam_stakes_winner IS NULL)::text AS dam_stakes_winner_unknown,
  count(*) FILTER (WHERE dam_stakes_placed IS TRUE)::text AS dam_stakes_placed_true,
  count(*) FILTER (WHERE dam_stakes_placed IS FALSE)::text AS dam_stakes_placed_false,
  count(*) FILTER (WHERE dam_stakes_placed IS NULL)::text AS dam_stakes_placed_unknown
FROM public.claim_game_horse_black_type
`.trim();

const COUNT_LINES = [
  ["total", "total"],
  ["own_stakes_winner true", "own_stakes_winner_true"],
  ["own_stakes_winner false", "own_stakes_winner_false"],
  ["own_stakes_winner unknown", "own_stakes_winner_unknown"],
  ["own_stakes_placed true", "own_stakes_placed_true"],
  ["own_stakes_placed false", "own_stakes_placed_false"],
  ["own_stakes_placed unknown", "own_stakes_placed_unknown"],
  ["dam_stakes_winner true", "dam_stakes_winner_true"],
  ["dam_stakes_winner false", "dam_stakes_winner_false"],
  ["dam_stakes_winner unknown", "dam_stakes_winner_unknown"],
  ["dam_stakes_placed true", "dam_stakes_placed_true"],
  ["dam_stakes_placed false", "dam_stakes_placed_false"],
  ["dam_stakes_placed unknown", "dam_stakes_placed_unknown"],
];

function assertMigrations(files) {
  const names = files.map((file) => path.basename(file));
  if (names.length !== MIGRATIONS.length || names.some((name, index) => name !== MIGRATIONS[index])) {
    throw new Error("This script only applies " + MIGRATIONS[0] + ".");
  }
  for (const file of files) {
    if (!fs.existsSync(file)) throw new Error("SQL file is missing: " + path.basename(file));
  }
}

async function run(files, client, log = console.log) {
  assertMigrations(files);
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
}

function formatCounts(row) {
  if (!row || typeof row !== "object") throw new Error("Black type counts could not be read.");
  return COUNT_LINES.map(([label, key]) => {
    if (row[key] == null) throw new Error("Black type counts could not be read.");
    return "claim_game_horse_black_type " + label + " " + String(row[key]);
  });
}

async function printCounts(client, log = console.log) {
  let check;
  try {
    check = await client.query(COUNT_SQL);
  } catch (error) {
    const failed = new Error("Black type count check failed.");
    failed.sqlError = error;
    throw failed;
  }
  const rows = check && Array.isArray(check.rows) ? check.rows : [];
  if (rows.length !== 1) throw new Error("Expected one claim_game_horse_black_type count row.");
  const lines = formatCounts(rows[0]);
  for (const line of lines) log(line);
  return rows[0];
}

async function withClient(env, work) {
  const url = env.DATABASE_URL == null ? "" : String(env.DATABASE_URL).trim();
  if (!url) {
    throw new Error("DATABASE_URL is not set in the server .env. This workflow does not invent a connection.");
  }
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
  const secret = typeof config.password === "string" ? config.password : "";
  const client = new Client(config);
  client.on("error", () => {});
  let connected = false;
  try {
    await client.connect();
    connected = true;
    return await work(client);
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
      // The migration error is the one to report. Closing the socket can fail after it.
    }
  }
}

async function main(env = process.env, argv = process.argv.slice(2)) {
  if (argv.length === 1 && argv[0] === "--counts") {
    await withClient(env, (client) => printCounts(client));
    return;
  }
  assertMigrations(argv);
  await withClient(env, (client) => run(argv, client));
}

if (require.main === module) {
  main().catch((error) => {
    console.error(formatError(error, error && error.secret));
    process.exit(1);
  });
}

module.exports = {
  COUNT_SQL,
  MIGRATIONS,
  assertMigrations,
  formatCounts,
  formatError,
  printCounts,
  redact,
  run,
  statementsOf,
};
