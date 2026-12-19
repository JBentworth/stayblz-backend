// Applies the Claim Game SQL files with Node's pg driver.
// The workflow copies this file and a private node_modules/pg onto the server.
// It does not install system packages and it does not print DATABASE_URL.
"use strict";

const fs = require("fs");
const path = require("path");

const MIGRATIONS = [
  "202612280002_claim_game.sql",
  "202612280004_claim_game_value.sql",
  "202612280005_claim_game_value_profile.sql",
];

const CHECK_SQL = `
SELECT table_name, row_count
FROM (
  SELECT 'claim_game_value_actions' AS table_name, count(*)::text AS row_count FROM public.claim_game_value_actions
  UNION ALL SELECT 'claim_game_consents', count(*)::text FROM public.claim_game_consents
  UNION ALL SELECT 'claim_game_profiles', count(*)::text FROM public.claim_game_profiles
  UNION ALL SELECT 'claim_game_scout_briefs', count(*)::text FROM public.claim_game_scout_briefs
  UNION ALL SELECT 'claim_game_scout_reports', count(*)::text FROM public.claim_game_scout_reports
  UNION ALL SELECT 'claim_game_value_entries', count(*)::text FROM public.claim_game_value_entries
  UNION ALL SELECT 'claim_game_value_reports', count(*)::text FROM public.claim_game_value_reports
  UNION ALL SELECT 'claim_game_watchlist', count(*)::text FROM public.claim_game_watchlist
) counts
ORDER BY table_name
`.trim();

const PROFILE_CHECK_SQL = `
SELECT
  EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'claim_game_value_entries'
      AND column_name = 'name_key'
  ) AS name_key,
  EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'stayblz_ai_usage_logs_feature_check'
      AND pg_get_constraintdef(oid) ILIKE '%claiming_value%'
  ) AS claiming_value
`.trim();

function redact(text, secret) {
  let out = String(text).replace(/postgres(?:ql)?:\/\/\S+/gi, "postgres://[redacted]");
  if (typeof secret === "string" && secret.length >= 8) out = out.split(secret).join("[redacted]");
  return out;
}

function formatError(error, secret) {
  const lines = [error && error.message ? error.message : "Claim Game database setup failed."];
  const sqlError = error && error.sqlError;
  if (sqlError) {
    if (sqlError.message) lines.push("ERROR: " + sqlError.message);
    if (sqlError.detail) lines.push("DETAIL: " + sqlError.detail);
    if (sqlError.hint) lines.push("HINT: " + sqlError.hint);
    if (sqlError.where) lines.push("CONTEXT: " + sqlError.where);
  }
  return redact(lines.join("\n"), secret);
}

// pg 8 treats sslmode=require as verify-full. psql does not check the certificate
// for require. useLibpqCompat follows psql. A URL with no sslmode still uses TLS,
// because the hosted database refuses a clear connection. disable stays off.
function connectionConfig(connectionString) {
  const parse = require("pg-connection-string").parse;
  const parsed = parse.toClientConfig(parse(connectionString, { useLibpqCompat: true }));
  if (parsed.ssl === undefined) parsed.ssl = { rejectUnauthorized: false };
  parsed.application_name = parsed.application_name || "stayblz-claim-game-db";
  parsed.connectionTimeoutMillis = 20000;
  delete parsed.connectionString;
  return parsed;
}

function assertMigrations(files) {
  const names = files.map((file) => path.basename(file));
  if (names.length !== MIGRATIONS.length || names.some((name, index) => name !== MIGRATIONS[index])) {
    throw new Error("This script only applies " + MIGRATIONS.join(", then ") + ".");
  }
  for (const file of files) {
    if (!fs.existsSync(file)) throw new Error("SQL file is missing: " + path.basename(file));
  }
}

// One statement at a time, as psql -f does. Dollar quotes keep a function body together.
// A semicolon inside a quote does not end the statement.
function statementsOf(sql) {
  const statements = [];
  let current = "";
  let i = 0;
  while (i < sql.length) {
    const c = sql[i];
    const next = sql[i + 1];
    if (c === "-" && next === "-") {
      const end = sql.indexOf("\n", i);
      const chunk = end === -1 ? sql.slice(i) : sql.slice(i, end + 1);
      current += chunk;
      i += chunk.length;
      continue;
    }
    if (c === "/" && next === "*") {
      const end = sql.indexOf("*/", i + 2);
      const chunk = end === -1 ? sql.slice(i) : sql.slice(i, end + 2);
      current += chunk;
      i += chunk.length;
      continue;
    }
    if (c === "'") {
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === "'") {
          if (sql[j + 1] === "'") {
            j += 2;
            continue;
          }
          j += 1;
          break;
        }
        j += 1;
      }
      current += sql.slice(i, j);
      i = j;
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === '"') {
          if (sql[j + 1] === '"') {
            j += 2;
            continue;
          }
          j += 1;
          break;
        }
        j += 1;
      }
      current += sql.slice(i, j);
      i = j;
      continue;
    }
    if (c === "$") {
      const tag = /^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/.exec(sql.slice(i));
      if (tag) {
        const end = sql.indexOf(tag[0], i + tag[0].length);
        const j = end === -1 ? sql.length : end + tag[0].length;
        current += sql.slice(i, j);
        i = j;
        continue;
      }
    }
    if (c === ";") {
      const statement = current.trim();
      if (statement && sqlWords(statement)) statements.push(statement);
      current = "";
      i += 1;
      continue;
    }
    current += c;
    i += 1;
  }
  const tail = current.trim();
  if (tail && sqlWords(tail)) statements.push(tail);
  return statements;
}

function sqlWords(statement) {
  return statement.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--[^\n]*/g, " ").trim();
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
    const failed = new Error("Claim Game table check failed.");
    failed.sqlError = error;
    throw failed;
  }
  const rows = check && Array.isArray(check.rows) ? check.rows : [];
  if (rows.length !== 8) throw new Error("Expected 8 Claim Game tables.");
  log("Claim Game tables:");
  for (const row of rows) log(String(row.table_name) + " " + String(row.row_count));
  let profile;
  try {
    profile = await client.query(PROFILE_CHECK_SQL);
  } catch (error) {
    const failed = new Error("Claim Game profile check failed.");
    failed.sqlError = error;
    throw failed;
  }
  const profileRows = profile && Array.isArray(profile.rows) ? profile.rows : [];
  if (profileRows.length !== 1) throw new Error("Expected the Claim Game profile check.");
  const nameKey = yesNo(profileRows[0].name_key);
  const claimingValue = yesNo(profileRows[0].claiming_value);
  log("claim_game_value_entries.name_key " + nameKey);
  log("stayblz_ai_usage_logs_feature_check claiming_value " + claimingValue);
  return rows;
}

function yesNo(value) {
  return value === true || value === "t" || value === "true" ? "yes" : "no";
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
  PROFILE_CHECK_SQL,
  assertMigrations,
  connectionConfig,
  formatError,
  redact,
  run,
  statementsOf,
};
