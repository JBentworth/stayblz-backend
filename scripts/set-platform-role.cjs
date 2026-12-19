// Sets one Stayblz account's platform_role through public.set_platform_role.
// The API key cannot call that function. This script uses DATABASE_URL, the same
// owner connection as the Claim Game database workflow, and does not print it.
"use strict";

const ROLES = ["member", "admin", "superadmin"];

function fail(message) {
  const error = new Error(message);
  error.exitCode = 1;
  return error;
}

function normalizeEmail(value) {
  const email = String(value ?? "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    throw fail("target_email must be one Stayblz account email.");
  }
  return email;
}

function normalizeRole(value) {
  const role = String(value ?? "").trim().toLowerCase();
  if (!ROLES.includes(role)) {
    throw fail("target_role must be member, admin, or superadmin.");
  }
  return role;
}

function storedRole(role) {
  return role === "member" ? "customer" : role;
}

function apiRole(role) {
  return role === "customer" ? "member" : role;
}

function redactEmail(email) {
  const at = String(email).lastIndexOf("@");
  if (at < 1) return "[redacted]";
  return "*@" + String(email).slice(at + 1);
}

function redact(text, secrets = []) {
  let out = String(text).replace(/postgres(?:ql)?:\/\/\S+/gi, "postgres://[redacted]");
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length >= 8) out = out.split(secret).join("[redacted]");
  }
  return out;
}

function connectionConfig(connectionString) {
  const parse = require("pg-connection-string").parse;
  const parsed = parse.toClientConfig(parse(connectionString, { useLibpqCompat: true }));
  if (parsed.ssl === undefined) parsed.ssl = { rejectUnauthorized: false };
  parsed.application_name = parsed.application_name || "stayblz-set-platform-role";
  parsed.connectionTimeoutMillis = 20000;
  delete parsed.connectionString;
  return parsed;
}

async function findActiveAccount(client, email) {
  const found = await client.query(
    "select id, email, platform_role, status from public.accounts where lower(email) = $1",
    [email],
  );
  const rows = Array.isArray(found.rows) ? found.rows : [];
  if (rows.length !== 1) throw fail("target_email must match exactly one Stayblz account.");
  if (rows[0].status !== "active") throw fail("That Stayblz account is not active.");
  return rows[0];
}

async function applyRole(client, email, stored) {
  try {
    const updated = await client.query(
      "select platform_role, status from public.set_platform_role($1, $2)",
      [email, stored],
    );
    const row = updated.rows && updated.rows[0];
    if (!row) throw fail("The platform role was not updated.");
    return row;
  } catch (error) {
    if (!error || error.code !== "42883") throw error;
    const updated = await client.query(
      "update public.accounts set platform_role = $1, acting_role = null, updated_at = now() where lower(email) = $2 and status = 'active' returning platform_role, status",
      [stored, email],
    );
    const row = updated.rows && updated.rows[0];
    if (!row) throw fail("The platform role was not updated.");
    return row;
  }
}

async function setPlatformRole(client, emailInput, roleInput) {
  const email = normalizeEmail(emailInput);
  const role = normalizeRole(roleInput);
  const account = await findActiveAccount(client, email);
  const previous = String(account.platform_role);
  const next = storedRole(role);
  const saved = previous === next ? account : await applyRole(client, email, next);
  return {
    email: redactEmail(email),
    from: apiRole(previous),
    to: apiRole(String(saved.platform_role || next)),
    status: String(saved.status || account.status),
    changed: previous !== next,
  };
}

function printResult(result, log = console.log) {
  log("account " + result.email);
  log("role " + result.from + " -> " + result.to);
  log("status " + result.status);
  if (!result.changed) log("unchanged");
}

async function main(env = process.env) {
  const email = env.TARGET_EMAIL;
  const role = env.TARGET_ROLE;
  normalizeEmail(email);
  normalizeRole(role);
  const url = env.DATABASE_URL == null ? "" : String(env.DATABASE_URL).trim();
  if (!url) throw fail("DATABASE_URL is not set in the server .env. This workflow does not invent a connection.");
  let Client;
  try {
    Client = require("pg").Client;
  } catch {
    throw fail("Node's pg module is not available next to this script. This run does not install system packages.");
  }
  let config;
  try {
    config = connectionConfig(url);
  } catch (error) {
    if (error && error.code === "MODULE_NOT_FOUND") {
      throw fail("Node's pg module is not available next to this script. This run does not install system packages.");
    }
    throw fail("DATABASE_URL could not be read as a Postgres connection string.");
  }
  const secret = typeof config.password === "string" ? config.password : "";
  const client = new Client(config);
  client.on("error", () => {});
  try {
    await client.connect();
    const result = await setPlatformRole(client, email, role);
    printResult(result);
    return result;
  } catch (error) {
    error.secret = secret;
    throw error;
  } finally {
    try {
      await client.end();
    } catch {
      // The role error is the one to report.
    }
  }
}

if (require.main === module) {
  main().catch((error) => {
    const message = redact(error && error.message ? error.message : "The platform role was not updated.", [
      error && error.secret,
      process.env.DATABASE_URL,
    ]);
    console.error(message);
    process.exit(error && error.exitCode ? error.exitCode : 1);
  });
}

module.exports = {
  ROLES,
  apiRole,
  connectionConfig,
  normalizeEmail,
  normalizeRole,
  printResult,
  redact,
  redactEmail,
  setPlatformRole,
  storedRole,
};
