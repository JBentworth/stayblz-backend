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
  "202701070007_challenge_breed_programs.sql",
];
const ROLLBACK = [
  "202701070007_challenge_breed_programs.down.sql",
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
const COLUMNS = [
  "challenge_config.admin_reserve_split",
  "challenge_config.commercial_book_multiplier",
  "challenge_config.founding_1_end",
  "challenge_config.founding_1_fee",
  "challenge_config.founding_2_end",
  "challenge_config.founding_2_fee",
  "challenge_config.founding_3_fee",
  "challenge_config.founding_wave_fee",
  "challenge_config.founding_wave_slots",
  "challenge_config.growth_wave_end",
  "challenge_config.growth_wave_fee",
  "challenge_config.mid_book_multiplier",
  "challenge_config.open_wave_fee",
  "challenge_config.purse_pool_split",
  "challenge_config.small_book_multiplier",
  "challenge_fee_ledger.breed",
  "challenge_nominations.breed",
  "challenge_quarter_locks.breed",
  "challenge_quarterly_payouts.breed",
  "challenge_stallion_slots.breed",
];
const SERVICE_GRANTS = ["DELETE", "INSERT", "SELECT", "UPDATE"];

const CHECK_SQL = `
SELECT item, detail
FROM (
  SELECT 'table' AS item, table_name AS detail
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
  UNION ALL
  SELECT 'column', table_name || '.' || column_name
  FROM information_schema.columns
  WHERE table_schema = 'public'
    AND (
      (table_name IN ('challenge_stallion_slots', 'challenge_nominations', 'challenge_fee_ledger', 'challenge_quarterly_payouts', 'challenge_quarter_locks') AND column_name = 'breed')
      OR (
        table_name = 'challenge_config'
        AND column_name IN (
          'founding_wave_fee',
          'founding_1_fee',
          'founding_2_fee',
          'founding_3_fee',
          'growth_wave_fee',
          'open_wave_fee',
          'small_book_multiplier',
          'mid_book_multiplier',
          'commercial_book_multiplier',
          'founding_1_end',
          'founding_2_end',
          'founding_wave_slots',
          'growth_wave_end',
          'purse_pool_split',
          'admin_reserve_split'
        )
      )
    )
  UNION ALL
  SELECT 'rls', c.relname
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relkind = 'r'
    AND c.relname = 'challenge_activity_events'
    AND c.relrowsecurity
  UNION ALL
  SELECT 'service_grant', privilege_type
  FROM information_schema.role_table_grants
  WHERE table_schema = 'public'
    AND table_name = 'challenge_activity_events'
    AND grantee = 'service_role'
    AND privilege_type IN ('SELECT', 'INSERT', 'UPDATE', 'DELETE')
  UNION ALL
  SELECT 'browser_grant', grantee || ':' || privilege_type
  FROM information_schema.role_table_grants
  WHERE table_schema = 'public'
    AND table_name = 'challenge_activity_events'
    AND grantee IN ('anon', 'authenticated', 'PUBLIC', 'public')
  UNION ALL
  SELECT 'policy', policyname || '=' || array_to_string(roles, ',')
  FROM pg_policies
  WHERE schemaname = 'public'
    AND tablename = 'challenge_activity_events'
) checks
ORDER BY item, detail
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

function details(rows, item) {
  return rows.filter((row) => row.item === item).map((row) => String(row.detail)).sort();
}

function assertChecks(direction, rows) {
  const tables = details(rows, "table");
  if (direction === "apply") {
    if (tables.join(",") !== TABLES.join(",")) throw new Error("Expected the Challenge tables.");
    if (details(rows, "column").join(",") !== COLUMNS.join(",")) {
      throw new Error("Expected the Challenge breed, wave, and split columns.");
    }
    if (details(rows, "rls").join(",") !== "challenge_activity_events") {
      throw new Error("Expected RLS on challenge_activity_events.");
    }
    if (details(rows, "service_grant").join(",") !== SERVICE_GRANTS.join(",")) {
      throw new Error("Expected service_role grants on challenge_activity_events.");
    }
    if (details(rows, "browser_grant").length !== 0) {
      throw new Error("Expected challenge_activity_events to stay closed to browser roles.");
    }
    for (const policy of details(rows, "policy")) {
      const roles = (policy.split("=")[1] || "").split(",").map((name) => name.trim()).filter(Boolean);
      if (roles.length === 0 || roles.some((name) => name !== "service_role")) {
        throw new Error("Expected challenge_activity_events policies to be service_role only.");
      }
    }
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
  for (const row of rows) log(String(row.item) + " " + String(row.detail));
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

module.exports = { APPLY, ROLLBACK, CHECK_SQL, TABLES, COLUMNS, SERVICE_GRANTS, assertChecks, assertFiles, filesFor, run };
