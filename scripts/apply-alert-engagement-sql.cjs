// Applies the two engagement-alert SQL files with Node's pg driver.
// The workflow copies this file, the SQL splitter it uses, and a private node_modules/pg onto the server.
// It does not install system packages and it does not print DATABASE_URL.
"use strict";

const fs = require("fs");
const path = require("path");
const { connectionConfig, formatError, redact, statementsOf } = require("./apply-claim-game-sql.cjs");

const MIGRATIONS = [
  "202612290001_alert_engagement.sql",
  "202612290002_alerts_default_on.sql",
];

const CHECK_SQL = `
SELECT item, detail
FROM (
  SELECT 'table' AS item, table_name AS detail
  FROM information_schema.tables
  WHERE table_schema = 'public'
    AND table_name IN ('app_events', 'alert_prefs', 'alert_deliveries', 'alert_bundles', 'alert_email_unsubs')
  UNION ALL
  SELECT 'column', column_name
  FROM information_schema.columns
  WHERE table_schema = 'public'
    AND table_name = 'accounts'
    AND column_name IN (
      'last_active_at', 'phone_e164', 'phone_verified_at', 'sms_opt_in_at',
      'sms_opt_in_source', 'sms_opt_out_at', 'email_unsubscribed_at',
      'push_enabled', 'push_opt_in_at', 'push_opt_in_source'
    )
  UNION ALL
  SELECT 'category', key || '=' || default_level
  FROM public.notification_categories
  WHERE key IN ('news', 'weekly_racing_digest', 'onboarding_return')
  UNION ALL
  SELECT 'default', 'notification_settings.enabled=' || column_default
  FROM information_schema.columns
  WHERE table_schema = 'public'
    AND table_name = 'notification_settings'
    AND column_name = 'enabled'
  UNION ALL
  SELECT 'default', 'racing_preferences.email_enabled=' || column_default
  FROM information_schema.columns
  WHERE table_schema = 'public'
    AND table_name = 'racing_preferences'
    AND column_name = 'email_enabled'
  UNION ALL
  SELECT 'default', 'alert_prefs.live_racing=' || column_default
  FROM information_schema.columns
  WHERE table_schema = 'public'
    AND table_name = 'alert_prefs'
    AND column_name = 'live_racing'
) checks
ORDER BY item, detail
`.trim();

const REQUIRED_TABLES = ["alert_bundles", "alert_deliveries", "alert_email_unsubs", "alert_prefs", "app_events"];
const REQUIRED_COLUMNS = [
  "email_unsubscribed_at",
  "last_active_at",
  "phone_e164",
  "phone_verified_at",
  "push_enabled",
  "push_opt_in_at",
  "push_opt_in_source",
  "sms_opt_in_at",
  "sms_opt_in_source",
  "sms_opt_out_at",
];

function assertMigrations(files) {
  const names = files.map((file) => path.basename(file));
  if (names.length !== MIGRATIONS.length || names.some((name, index) => name !== MIGRATIONS[index])) {
    throw new Error("This script only applies " + MIGRATIONS[0] + " and then " + MIGRATIONS[1] + ".");
  }
  for (const file of files) {
    if (!fs.existsSync(file)) throw new Error("SQL file is missing: " + path.basename(file));
  }
}

function assertChecks(rows) {
  const tables = rows.filter((row) => row.item === "table").map((row) => String(row.detail)).sort();
  const columns = rows.filter((row) => row.item === "column").map((row) => String(row.detail)).sort();
  const categories = rows.filter((row) => row.item === "category").map((row) => String(row.detail)).sort();
  const defaults = rows.filter((row) => row.item === "default").map((row) => String(row.detail));
  if (tables.join(",") !== REQUIRED_TABLES.join(",")) {
    throw new Error("Expected alert tables: " + REQUIRED_TABLES.join(", ") + ".");
  }
  if (columns.join(",") !== REQUIRED_COLUMNS.join(",")) {
    throw new Error("Expected alert columns on accounts.");
  }
  if (categories.join(",") !== "news=all,onboarding_return=all,weekly_racing_digest=all") {
    throw new Error("Expected news, weekly racing digest, and onboarding alerts to default to all.");
  }
  const joined = defaults.join(" ");
  if (!/notification_settings\.enabled=true/.test(joined)) {
    throw new Error("Expected notification_settings.enabled to default true.");
  }
  if (!/racing_preferences\.email_enabled=true/.test(joined)) {
    throw new Error("Expected racing_preferences.email_enabled to default true.");
  }
  if (!/alert_prefs\.live_racing=true/.test(joined)) {
    throw new Error("Expected alert_prefs.live_racing to default true.");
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
    const failed = new Error("Alert table check failed.");
    failed.sqlError = error;
    throw failed;
  }
  const rows = check && Array.isArray(check.rows) ? check.rows : [];
  assertChecks(rows);
  log("Alert schema:");
  for (const row of rows) log(String(row.item) + " " + String(row.detail));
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
  config.application_name = "stayblz-alert-db";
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
  REQUIRED_COLUMNS,
  REQUIRED_TABLES,
  assertChecks,
  assertMigrations,
  run,
};
