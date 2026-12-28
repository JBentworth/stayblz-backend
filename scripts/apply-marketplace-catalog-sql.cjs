// Applies migrations/202612290013_marketplace_catalog.sql with Node's pg driver.
// The workflow copies this file, the SQL splitter it uses, and a private node_modules/pg onto the server.
// It does not install system packages and it does not print DATABASE_URL.
"use strict";

const fs = require("fs");
const path = require("path");
const { connectionConfig, formatError, statementsOf } = require("./apply-claim-game-sql.cjs");

const MIGRATION = "202612290013_marketplace_catalog.sql";

const CHECK_SQL = `
SELECT item, detail
FROM (
  SELECT 'column' AS item, table_name || '.' || column_name AS detail
  FROM information_schema.columns
  WHERE table_schema = 'public'
    AND (
      (table_name = 'marketplace_listings' AND column_name IN (
        'horse_id', 'sire', 'dam', 'broodmare_sire', 'second_dam', 'female_family_highlights',
        'foaled_year', 'state_bred', 'registration_number', 'tattoo_or_microchip',
        'consignor_name', 'barn_name', 'pedigree_tree', 'race_record', 'training_status',
        'soundness_notes', 'catalog_videos', 'repository_docs', 'breeding_status', 'catalog_narrative'
      ))
      OR (table_name = 'marketplace_files' AND column_name IN ('angle', 'video_kind'))
    )
  UNION ALL
  SELECT 'index', indexname
  FROM pg_indexes
  WHERE schemaname = 'public'
    AND indexname = 'marketplace_listings_horse_idx'
  UNION ALL
  SELECT 'count', 'marketplace_listings=' || count(*)::text
  FROM public.marketplace_listings
) checks
ORDER BY item, detail
`.trim();

const EXPECTED_COLUMNS = [
  "marketplace_files.angle",
  "marketplace_files.video_kind",
  "marketplace_listings.barn_name",
  "marketplace_listings.breeding_status",
  "marketplace_listings.broodmare_sire",
  "marketplace_listings.catalog_narrative",
  "marketplace_listings.catalog_videos",
  "marketplace_listings.consignor_name",
  "marketplace_listings.dam",
  "marketplace_listings.female_family_highlights",
  "marketplace_listings.foaled_year",
  "marketplace_listings.horse_id",
  "marketplace_listings.pedigree_tree",
  "marketplace_listings.race_record",
  "marketplace_listings.registration_number",
  "marketplace_listings.repository_docs",
  "marketplace_listings.second_dam",
  "marketplace_listings.sire",
  "marketplace_listings.soundness_notes",
  "marketplace_listings.state_bred",
  "marketplace_listings.tattoo_or_microchip",
  "marketplace_listings.training_status",
];

function assertMigration(file) {
  if (path.basename(file) !== MIGRATION) {
    throw new Error("This script only applies " + MIGRATION + ".");
  }
  if (!fs.existsSync(file)) throw new Error("SQL file is missing: " + MIGRATION);
}

function assertChecks(rows) {
  const columns = rows.filter((row) => row.item === "column").map((row) => String(row.detail)).sort();
  const indexes = rows.filter((row) => row.item === "index").map((row) => String(row.detail));
  const counts = rows.filter((row) => row.item === "count").map((row) => String(row.detail));
  if (columns.join(",") !== EXPECTED_COLUMNS.join(",")) {
    throw new Error("Expected Marketplace catalog columns are missing.");
  }
  if (indexes.join(",") !== "marketplace_listings_horse_idx") {
    throw new Error("Expected index marketplace_listings_horse_idx.");
  }
  if (counts.length !== 1) {
    throw new Error("Expected a row count for marketplace_listings.");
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
    const failed = new Error("Marketplace catalog schema check failed.");
    failed.sqlError = error;
    throw failed;
  }
  const rows = check && Array.isArray(check.rows) ? check.rows : [];
  assertChecks(rows);
  log("Marketplace catalog schema:");
  for (const row of rows) log(String(row.item) + " " + String(row.detail));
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
  config.application_name = "stayblz-marketplace-catalog-db";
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
  EXPECTED_COLUMNS,
  MIGRATION,
  assertChecks,
  assertMigration,
  run,
};
