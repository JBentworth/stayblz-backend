// Imports a Claim Game value report with the same function as
// POST /api/claim-game/value-reports. The workflow copies this file to the
// server and runs it against the deployed dist/. It does not print secrets.
"use strict";

const dns = require("node:dns/promises");
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");

const MAX_BYTES = 16 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const DOWNLOAD_MS = 60_000;

function fail(message) {
  const error = new Error(message);
  error.exitCode = 1;
  return error;
}

function redact(text, secrets = []) {
  let out = String(text);
  out = out.replace(/postgres(?:ql)?:\/\/\S+/gi, "postgres://[redacted]");
  out = out.replace(/https:\/\/[^\s"'\\]+/gi, (url) => {
    try {
      const parsed = new URL(url);
      return parsed.origin + "/[redacted]";
    } catch {
      return "https://[redacted]";
    }
  });
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length >= 8) out = out.split(secret).join("[redacted]");
  }
  return out;
}

function secretsFrom(env = process.env) {
  return [
    env.SUPABASE_SECRET_KEY,
    env.SUPABASE_PUBLISHABLE_KEY,
    env.DATABASE_URL,
    env.R2_SECRET_ACCESS_KEY,
    env.R2_ACCESS_KEY_ID,
    env.REPORT_URL,
  ].filter((value) => typeof value === "string" && value.length >= 8);
}

function ipv4Private(ip) {
  const parts = ip.split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [a, b] = parts;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    a >= 224
  );
}

function ipv6Private(ip) {
  const value = ip.toLowerCase();
  return (
    value === "::" ||
    value === "::1" ||
    value.startsWith("fc") ||
    value.startsWith("fd") ||
    value.startsWith("fe80:") ||
    value.startsWith("::ffff:")
  );
}

function addressPrivate(ip) {
  if (net.isIP(ip) === 4) return ipv4Private(ip);
  if (net.isIP(ip) === 6) return ipv6Private(ip);
  return true;
}

function parseReportUrl(raw) {
  const text = String(raw ?? "").trim();
  if (!text) throw fail("report_url is required.");
  let url;
  try {
    url = new URL(text);
  } catch {
    throw fail("report_url must be an https address.");
  }
  if (url.protocol !== "https:") throw fail("report_url must be an https address.");
  if (url.username || url.password) throw fail("report_url must not include a user name or password.");
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) {
    throw fail("report_url must be a public https host.");
  }
  if (net.isIP(host) && addressPrivate(host)) throw fail("report_url must be a public https host.");
  return url;
}

async function assertPublicHost(url) {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(host)) {
    if (addressPrivate(host)) throw fail("report_url must be a public https host.");
    return;
  }
  let records;
  try {
    records = await dns.lookup(host, { all: true });
  } catch {
    throw fail("report_url host could not be resolved.");
  }
  if (!records.length || records.some((row) => addressPrivate(row.address))) {
    throw fail("report_url must be a public https host.");
  }
}

function reportHost(raw) {
  return parseReportUrl(raw).hostname;
}

async function downloadReport(raw, dest, fetchImpl = fetch) {
  let current = parseReportUrl(raw);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    await assertPublicHost(current);
    const response = await fetchImpl(current, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(DOWNLOAD_MS),
      headers: { Accept: "application/json,application/octet-stream;q=0.9,*/*;q=0.1" },
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) throw fail("The report URL redirected without a Location.");
      current = parseReportUrl(new URL(location, current).href);
      continue;
    }
    if (!response.ok) throw fail("The report URL answered HTTP " + response.status + ".");
    const declared = Number(response.headers.get("content-length") || "0");
    if (declared > MAX_BYTES) throw fail("The value report is larger than 16 MB.");
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > MAX_BYTES) throw fail("The value report is larger than 16 MB.");
    if (!buffer.length) throw fail("The report URL returned an empty file.");
    fs.writeFileSync(dest, buffer);
    return { bytes: buffer.length, host: current.hostname };
  }
  throw fail("The report URL redirected too many times.");
}

function readReportFile(file) {
  if (!file || !fs.existsSync(file)) throw fail("The value report file is missing.");
  const stat = fs.statSync(file);
  if (!stat.isFile()) throw fail("The value report path is not a file.");
  if (stat.size > MAX_BYTES) throw fail("The value report is larger than 16 MB.");
  if (stat.size === 0) throw fail("The value report file is empty.");
  let body;
  try {
    body = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    throw fail("The value report is not JSON.");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw fail("The value report must be a JSON object.");
  }
  return body;
}

function normalizeEmail(value) {
  const email = String(value ?? "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    throw fail("actor_email must be a Stayblz admin email.");
  }
  return email;
}

function actorAllowed(account, effectiveRole) {
  if (!account || account.status !== "active") return false;
  const role = effectiveRole(account);
  return role === "admin" || role === "superadmin";
}

function appRoot(explicit) {
  const root = path.resolve(explicit || process.env.STAYBLZ_ROOT || process.cwd());
  const marker = path.join(root, "dist", "lib", "claimGameValue.js");
  if (!fs.existsSync(marker)) {
    throw fail("The deployed API build is missing dist/lib/claimGameValue.js. Deploy main before importing.");
  }
  return root;
}

function loadApp(root) {
  process.chdir(root);
  require(path.join(root, "dist", "lib", "loadEnv.js"));
  return {
    supabase: require(path.join(root, "dist", "lib", "supabase.js")).supabase,
    importValueReport: require(path.join(root, "dist", "lib", "claimGameValue.js")).importValueReport,
    effectiveRole: require(path.join(root, "dist", "lib", "accounts.js")).effectiveRole,
    ClaimGameUnavailable: require(path.join(root, "dist", "lib", "claimGame.js")).ClaimGameUnavailable,
  };
}

async function findActor(supabase, email, effectiveRole) {
  const found = await supabase
    .from("accounts")
    .select("id,email,platform_role,acting_role,status")
    .eq("email", email)
    .limit(2);
  if (found.error) throw fail("The importer account could not be read.");
  const rows = Array.isArray(found.data) ? found.data : [];
  if (rows.length !== 1) throw fail("actor_email must match one Stayblz account.");
  if (!actorAllowed(rows[0], effectiveRole)) {
    throw fail("Only a Stayblz admin can import a value report.");
  }
  return rows[0];
}

function summarize(saved) {
  const skipped = Array.isArray(saved.skipped) ? saved.skipped : [];
  const report = saved.report && typeof saved.report === "object" ? saved.report : {};
  return {
    reportId: report.id ?? null,
    title: report.title ?? null,
    generated: report.generated ?? null,
    saved: Number(saved.saved ?? 0),
    inserted: Number(saved.inserted ?? 0),
    updated: Number(saved.updated ?? 0),
    removed: Number(saved.removed ?? 0),
    skipped: skipped.length,
    skippedSample: skipped.slice(0, 20),
  };
}

async function importReportFile(file, actorEmail, options = {}) {
  const root = appRoot(options.root);
  const body = readReportFile(file);
  const email = normalizeEmail(actorEmail);
  const app = options.app || loadApp(root);
  const actor = await findActor(app.supabase, email, app.effectiveRole);
  console.log("Saving the value report in batches of 25 horses.");
  let saved;
  try {
    saved = await app.importValueReport(actor.id, body);
  } catch (error) {
    if (app.ClaimGameUnavailable && error instanceof app.ClaimGameUnavailable) {
      throw fail(error.message || "Claim Game isn't ready yet.");
    }
    throw error;
  }
  if (saved && saved.error) {
    const detail = saved.code ? saved.code + ": " + saved.error : saved.error;
    throw fail(detail);
  }
  return summarize(saved);
}

function printSummary(summary, log = console.log) {
  log("Claim Game value report imported");
  if (summary.reportId) log("report " + summary.reportId);
  if (summary.title) log("title " + summary.title);
  if (summary.generated) log("generated " + summary.generated);
  log("saved " + summary.saved);
  log("inserted " + summary.inserted);
  log("updated " + summary.updated);
  log("removed " + summary.removed);
  log("skipped " + summary.skipped);
  for (const row of summary.skippedSample) {
    log("skipped horse " + (row.horse || "(no name)") + ": " + (row.reason || "skipped"));
  }
}

function argValue(args, name) {
  const index = args.indexOf(name);
  if (index < 0) return "";
  return args[index + 1] && !args[index + 1].startsWith("--") ? args[index + 1] : "";
}

async function main(argv = process.argv.slice(2), env = process.env) {
  if (argv.includes("--download")) {
    const dest = argValue(argv, "--download");
    if (!dest) throw fail("Pass --download with a destination path.");
    const result = await downloadReport(env.REPORT_URL, dest);
    console.log("Downloaded the value report from " + result.host + " (" + result.bytes + " bytes).");
    return result;
  }
  const file = argValue(argv, "--file");
  const emailFile = argValue(argv, "--actor-email-file");
  const email = emailFile ? fs.readFileSync(emailFile, "utf8") : argValue(argv, "--actor-email") || env.ACTOR_EMAIL;
  const summary = await importReportFile(file, email, { root: argValue(argv, "--root") || env.STAYBLZ_ROOT });
  printSummary(summary);
  return summary;
}

if (require.main === module) {
  main().catch((error) => {
    const message = redact(error && error.message ? error.message : "The value report import failed.", secretsFrom());
    console.error(message);
    process.exit(error && error.exitCode ? error.exitCode : 1);
  });
}

module.exports = {
  MAX_BYTES,
  actorAllowed,
  assertPublicHost,
  downloadReport,
  importReportFile,
  normalizeEmail,
  parseReportUrl,
  readReportFile,
  redact,
  reportHost,
  summarize,
};
