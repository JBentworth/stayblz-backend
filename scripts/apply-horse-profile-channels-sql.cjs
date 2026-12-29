// Applies the horse profile replay channels SQL migration with Node's pg driver.
// apply: 202701030002_official_replay_channels.sql, 202701030003_single_race_replay_channels.sql
// rollback: 202701030003_single_race_replay_channels.down.sql, 202701030002_official_replay_channels.down.sql
// The workflow copies this file, the SQL splitter, the SQL files, and a private node_modules/pg.
// It does not install system packages and it does not print DATABASE_URL.
"use strict";

const fs = require("fs");
const path = require("path");
const { connectionConfig, formatError, statementsOf } = require("./apply-claim-game-sql.cjs");

const APPLY = ["202701030002_official_replay_channels.sql", "202701030003_single_race_replay_channels.sql"];
const ROLLBACK = ["202701030003_single_race_replay_channels.down.sql", "202701030002_official_replay_channels.down.sql"];
const EXPECTED_APPLY = [
  "channel UC283mFZQdF5R1N3-XErLcNg",
  "channel UC7NsS9H61hQ51JLeaHHeivA",
  "channel UCNhciVK31Coupj7VpFrQSZA",
  "channel UCTfeLVhKhulmCkbseRLggoQ",
  "channel UCZPwm5nBXbeRLYA5QB1OZaQ",
  "channel UCe3xqxd95jp8W6m_O93L-hg",
  "channel UCzU39Vjjyv2_SXipboFPAsQ",
];
const EXPECTED_GONE = EXPECTED_APPLY;

const CHANNELS = [
  "UCzU39Vjjyv2_SXipboFPAsQ",
  "UCNhciVK31Coupj7VpFrQSZA",
  "UCTfeLVhKhulmCkbseRLggoQ",
  "UC283mFZQdF5R1N3-XErLcNg",
  "UCe3xqxd95jp8W6m_O93L-hg",
  "UC7NsS9H61hQ51JLeaHHeivA",
  "UCZPwm5nBXbeRLYA5QB1OZaQ",
];

const CHECK_SQL = `
SELECT 'channel ' || channel_id AS detail
FROM public.youtube_channels
WHERE channel_id IN (
  'UCzU39Vjjyv2_SXipboFPAsQ',
  'UCNhciVK31Coupj7VpFrQSZA',
  'UCTfeLVhKhulmCkbseRLggoQ',
  'UC283mFZQdF5R1N3-XErLcNg',
  'UCe3xqxd95jp8W6m_O93L-hg',
  'UC7NsS9H61hQ51JLeaHHeivA',
  'UCZPwm5nBXbeRLYA5QB1OZaQ'
)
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
  const details = rows.map((row) => String(row.detail)).sort();
  if (direction === "apply") {
    const expected = [...EXPECTED_APPLY].sort();
    if (details.join(",") !== expected.join(",")) throw new Error("Expected the horse profile replay channels schema after apply.");
  } else {
    const leftover = details.filter((d) => EXPECTED_GONE.includes(d));
    if (leftover.length !== 0) throw new Error("Expected the horse profile replay channels schema to be gone.");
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
  log("horse profile replay channels schema:");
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
  config.application_name = "stayblz-horse-profile-channels-db";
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

module.exports = { APPLY, ROLLBACK, CHECK_SQL, CHANNELS, EXPECTED_APPLY, EXPECTED_GONE, assertChecks, assertFiles, filesFor, run };
