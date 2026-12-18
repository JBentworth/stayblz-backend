// Applies the saved FormFav archive tables with Node's pg driver.
// The workflow copies this file, the SQL splitter it uses, and a private node_modules/pg onto the server.
// It does not install system packages and it does not print DATABASE_URL.
"use strict";

const fs = require("fs");
const path = require("path");
const { connectionConfig, formatError, redact, statementsOf } = require("./apply-claim-game-sql.cjs");

const MIGRATIONS = [
  "202612120001_formfav_archive.sql",
  "202612270002_formfav_archive.sql",
];

const CHECK_SQL = `
SELECT table_name, row_count
FROM (
  SELECT 'formfav_archive' AS table_name, count(*)::text AS row_count FROM public.formfav_archive
  UNION ALL SELECT 'formfav_cards', count(*)::text FROM public.formfav_cards
  UNION ALL SELECT 'formfav_entries', count(*)::text FROM public.formfav_entries
  UNION ALL SELECT 'formfav_horse_profiles', count(*)::text FROM public.formfav_horse_profiles
  UNION ALL SELECT 'formfav_meetings', count(*)::text FROM public.formfav_meetings
  UNION ALL SELECT 'formfav_person_profiles', count(*)::text FROM public.formfav_person_profiles
  UNION ALL SELECT 'formfav_predictions', count(*)::text FROM public.formfav_predictions
  UNION ALL SELECT 'formfav_snapshots', count(*)::text FROM public.formfav_snapshots
  UNION ALL SELECT 'formfav_track_bias', count(*)::text FROM public.formfav_track_bias
  UNION ALL SELECT 'formfav_workouts', count(*)::text FROM public.formfav_workouts
) counts
ORDER BY table_name
`.trim();

function assertMigrations(files) {
  const names = files.map((file) => path.basename(file));
  if (names.length !== MIGRATIONS.length || names.some((name, index) => name !== MIGRATIONS[index])) {
    throw new Error("This script only applies " + MIGRATIONS[0] + " and then " + MIGRATIONS[1] + ".");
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
  let check;
  try {
    check = await client.query(CHECK_SQL);
  } catch (error) {
    const failed = new Error("FormFav archive table check failed.");
    failed.sqlError = error;
    throw failed;
  }
  const rows = check && Array.isArray(check.rows) ? check.rows : [];
  if (rows.length !== MIGRATIONS.length * 5) throw new Error("Expected 10 FormFav archive tables.");
  log("FormFav archive tables:");
  for (const row of rows) log(String(row.table_name) + " " + String(row.row_count));
  return rows;
}

async function main(env = process.env, files = process.argv.slice(2)) {
  const url = env.DATABASE_URL == null ? "" : String(env.DATABASE_URL).trim();
  if (!url) {
    throw new Error("DATABASE_URL is not set in the server .env. This workflow does not invent a connection.");
  }
  assertMigrations(files);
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
    await run(files, client);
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

if (require.main === module) {
  main().catch((error) => {
    console.error(formatError(error, error && error.secret));
    process.exit(1);
  });
}

module.exports = {
  CHECK_SQL,
  MIGRATIONS,
  assertMigrations,
  formatError,
  redact,
  run,
  statementsOf,
};
