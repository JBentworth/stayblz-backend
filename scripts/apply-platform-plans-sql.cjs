// Applies the platform plans SQL migration with Node's pg driver.
"use strict";

const fs = require("fs");
const path = require("path");
const { connectionConfig, formatError, statementsOf } = require("./apply-claim-game-sql.cjs");

const APPLY = ["202701080006_platform_plans.sql"];
const ROLLBACK = ["202701080006_platform_plans.down.sql"];
const TABLES = [
  "platform_plan_subscriptions",
  "platform_usage_months",
  "platform_usage_events",
  "platform_plan_prompts",
  "platform_stripe_events",
];

const CHECK_SQL = `
SELECT 'table ' || table_name AS detail
FROM information_schema.tables
WHERE table_schema = 'public' AND table_name IN (
  'platform_plan_subscriptions',
  'platform_usage_months',
  'platform_usage_events',
  'platform_plan_prompts',
  'platform_stripe_events'
)
ORDER BY detail
`.trim();

function filesFor(direction) {
  if (direction === "apply") return APPLY;
  if (direction === "rollback") return ROLLBACK;
  throw new Error("Direction must be apply or rollback.");
}

async function main() {
  const direction = process.argv[2];
  const files = process.argv.slice(3);
  const expected = filesFor(direction);
  const names = files.map((file) => path.basename(file));
  if (names.join(",") !== expected.join(",")) throw new Error("This script runs " + expected.join(", ") + ".");
  for (const file of files) {
    if (!fs.existsSync(file)) throw new Error("SQL file is missing: " + path.basename(file));
  }
  const { Client } = require("pg");
  const client = new Client(connectionConfig());
  await client.connect();
  try {
    for (const file of files) {
      const sql = fs.readFileSync(file, "utf8");
      for (const statement of statementsOf(sql)) {
        await client.query(statement);
      }
    }
    if (direction === "apply") {
      const found = await client.query(CHECK_SQL);
      const have = new Set(found.rows.map((row) => row.detail));
      for (const table of TABLES) {
        if (!have.has("table " + table)) throw new Error("Missing table after apply: " + table);
      }
      console.log("platform plans migration applied");
    } else {
      console.log("platform plans migration rolled back");
    }
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error(formatError(error));
  process.exit(1);
});
