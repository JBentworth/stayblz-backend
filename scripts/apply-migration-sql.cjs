// Applies or rolls back one named migration with Node's pg driver.
// The workflow copies this file and a private node_modules/pg onto the server.
// It does not print DATABASE_URL.
"use strict";

const fs = require("fs");
const path = require("path");
const { connectionConfig, formatError, statementsOf } = require("./apply-claim-game-sql.cjs");

const BASENAME = /^[0-9]{12}_[a-z0-9_]+\.sql$/;
const LEDGER_SQL = `
create table if not exists public.schema_migrations (
  version text primary key,
  applied_at timestamptz not null default now()
)
`.trim();

function migrationName(input) {
  const name = path.basename(String(input || ""));
  if (name !== String(input || "") || !BASENAME.test(name) || name.endsWith(".down.sql")) {
    throw new Error("Send a migration filename from the migrations folder, such as 202701090003_barn_watch_monitoring.sql.");
  }
  return name;
}

function filesFor(direction, filename) {
  const name = migrationName(filename);
  if (direction === "apply") return [name];
  if (direction === "rollback") return [name.replace(/\.sql$/, ".down.sql")];
  throw new Error("Direction must be apply or rollback.");
}

function assertPair(migrationsDir, filename) {
  const name = migrationName(filename);
  const sql = path.join(migrationsDir, name);
  const down = path.join(migrationsDir, name.replace(/\.sql$/, ".down.sql"));
  if (!fs.existsSync(sql)) throw new Error("Migration file is missing: " + name);
  if (!fs.existsSync(down)) throw new Error("Matching down file is missing: " + path.basename(down));
  return { name, sql, down };
}

function readRequest(text) {
  const lines = String(text || "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const direction = lines[0];
  if (direction !== "apply" && direction !== "rollback") {
    throw new Error("The request file must start with apply or rollback.");
  }
  const approved = lines.find((line) => line.toLowerCase().startsWith("approved-by:"));
  if (!approved || !/^approved-by:\s+\S/.test(approved)) {
    throw new Error("The request file needs an approved-by line.");
  }
  return { direction, approvedBy: approved.slice("approved-by:".length).trim() };
}

function tableNames(sql) {
  const names = new Set();
  const created = sql.matchAll(/create\s+table\s+(?:if\s+not\s+exists\s+)?(?:public\.)?([a-z0-9_]+)/gi);
  const dropped = sql.matchAll(/drop\s+table\s+(?:if\s+exists\s+)?(?:public\.)?([a-z0-9_]+)/gi);
  for (const match of created) names.add(match[1]);
  for (const match of dropped) names.add(match[1]);
  return [...names].sort();
}

function stripTransaction(sql) {
  return sql
    .replace(/^\s*begin\s*;\s*$/gim, "")
    .replace(/^\s*commit\s*;\s*$/gim, "");
}

async function tableCheck(client, names) {
  const rows = [];
  for (const name of names) {
    const found = await client.query("select to_regclass($1) as reg", ["public." + name]);
    const exists = Boolean(found.rows[0] && found.rows[0].reg);
    let count = null;
    if (exists) {
      const counted = await client.query("select count(*)::int as n from public." + name);
      count = counted.rows[0].n;
    }
    rows.push({ table: name, exists, rows: count });
  }
  return rows;
}

function formatCheck(label, rows) {
  const lines = [label];
  if (!rows.length) lines.push("(no tables named in this file)");
  for (const row of rows) {
    lines.push(row.table + " " + (row.exists ? "present rows=" + row.rows : "missing"));
  }
  return lines.join("\n");
}

async function run(direction, filename, migrationsDir, client, log = console.log) {
  const pair = assertPair(migrationsDir, filename);
  const file = direction === "apply" ? pair.sql : pair.down;
  const sql = fs.readFileSync(file, "utf8");
  const names = tableNames(sql + "\n" + fs.readFileSync(pair.sql, "utf8"));
  await client.query("begin");
  try {
    await client.query(LEDGER_SQL);
    const ledger = await client.query("select version from public.schema_migrations where version = $1", [pair.name]);
    const already = ledger.rows.length > 0;
    if (direction === "apply" && already) {
      await client.query("commit");
      log("Already applied " + pair.name + ". Skipping.");
      const after = await tableCheck(client, names);
      log(formatCheck("After:", after));
      return { skipped: true, before: after, after };
    }
    if (direction === "apply" && names.length) {
      const beforeExisting = await tableCheck(client, names);
      if (beforeExisting.every((row) => row.exists)) {
        await client.query("insert into public.schema_migrations(version) values ($1)", [pair.name]);
        await client.query("commit");
        log("Tables for " + pair.name + " already exist. Recorded the ledger and skipped.");
        log(formatCheck("After:", beforeExisting));
        return { skipped: true, before: beforeExisting, after: beforeExisting };
      }
    }
    if (direction === "rollback" && !already) {
      throw new Error(pair.name + " is not in schema_migrations, so rollback was refused.");
    }
    const before = await tableCheck(client, names);
    log(formatCheck("Before:", before));
    for (const statement of statementsOf(stripTransaction(sql))) {
      try {
        await client.query(statement);
      } catch (error) {
        const failed = new Error("Migration failed: " + path.basename(file));
        failed.sqlError = error;
        throw failed;
      }
    }
    if (direction === "apply") {
      await client.query("insert into public.schema_migrations(version) values ($1)", [pair.name]);
    } else {
      await client.query("delete from public.schema_migrations where version = $1", [pair.name]);
    }
    await client.query("commit");
  } catch (error) {
    try { await client.query("rollback"); } catch { /* The migration error is the one to report. */ }
    throw error;
  }
  const after = await tableCheck(client, names);
  log(formatCheck("After:", after));
  log((direction === "apply" ? "Applied " : "Rolled back ") + pair.name);
  return { skipped: false, after };
}

async function main(env = process.env, argv = process.argv.slice(2)) {
  const url = env.DATABASE_URL == null ? "" : String(env.DATABASE_URL).trim();
  if (!url) throw new Error("DATABASE_URL is not set in the server .env. This workflow does not invent a connection.");
  const direction = argv[0];
  const filename = argv[1];
  const migrationsDir = argv[2] || path.join(__dirname, "..", "migrations");
  filesFor(direction, filename);
  let Client;
  try {
    Client = require("pg").Client;
  } catch {
    throw new Error("Node's pg module is not available next to this script. This run does not install system packages.");
  }
  const config = connectionConfig(url);
  config.application_name = "stayblz-apply-migration";
  const secret = typeof config.password === "string" ? config.password : "";
  const client = new Client(config);
  client.on("error", () => {});
  let connected = false;
  try {
    await client.connect();
    connected = true;
    await run(direction, filename, migrationsDir, client);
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
    try { await client.end(); } catch { /* Closing can fail after the migration error. */ }
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(formatError(error, error && error.secret));
    process.exit(1);
  });
}

module.exports = {
  assertPair,
  filesFor,
  migrationName,
  readRequest,
  run,
  stripTransaction,
  tableNames,
};
