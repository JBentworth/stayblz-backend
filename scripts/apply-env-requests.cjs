// Decrypts and upserts allowlisted server env requests. Never prints values.
"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const ALLOWED = new Set([
  "FEATURE_BARN_WATCH",
  "FEATURE_BARN_WATCH_CALLS",
  "BARN_CAMERAS_JSON",
  "BARN_WATCH_TOKEN_SECRET",
  "BARN_WATCH_DEVICE_KEYS_JSON",
  "TELNYX_VOICE_API_KEY",
  "TELNYX_VOICE_FROM_NUMBER",
  "TELNYX_VOICE_CONNECTION_ID",
  "TELNYX_VOICE_PUBLIC_KEY",
  "TELNYX_VOICE_OUTBOUND_PROFILE_ID",
  "VAPID_PUBLIC_KEY",
  "VAPID_PRIVATE_KEY",
  "VAPID_SUBJECT",
  "YOUTUBE_API_KEY",
]);

function parseEnv(text) {
  const lines = String(text || "").split(/\n/);
  const values = new Map();
  for (const line of lines) {
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    let value = match[2].replace(/\r$/, "");
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.endsWith(quote) && value.length >= 2) value = value.slice(1, -1);
    values.set(match[1], value);
  }
  return { lines, values };
}

function needsQuotes(value) {
  return value === "" || /[\s#"'\\=&]/.test(value);
}

function formatValue(value) {
  if (!needsQuotes(value)) return value;
  // loadEnv takes a single-quoted value verbatim.
  if (!value.includes("'") && !value.includes("\n") && !value.includes("\r")) {
    return "'" + value + "'";
  }
  // Double quotes: loadEnv unescapes only \n. A literal \n sequence cannot round-trip.
  if (value.includes("\r") || value.includes("\\n")) {
    throw new Error("Env value cannot be represented exactly.");
  }
  return '"' + value.replace(/\n/g, "\\n") + '"';
}

function upsertEnv(text, updates) {
  const parsed = parseEnv(text);
  const seen = new Set();
  const lines = parsed.lines.map((line) => {
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    if (!match || !updates.has(match[1])) return line;
    seen.add(match[1]);
    return match[1] + "=" + formatValue(updates.get(match[1]));
  });
  for (const [key, value] of updates) {
    if (!seen.has(key)) lines.push(key + "=" + formatValue(value));
  }
  return lines.join("\n").replace(/\n*$/, "\n");
}

function decryptRequest(privateKeyPem, payload) {
  if (!payload || typeof payload !== "object") throw new Error("Encrypted request is not an object.");
  const wrapped = Buffer.from(String(payload.key || ""), "base64");
  const iv = Buffer.from(String(payload.iv || ""), "hex");
  const data = Buffer.from(String(payload.data || ""), "base64");
  if (iv.length !== 16) throw new Error("Encrypted request iv must be 16 bytes of hex.");
  const key = crypto.privateDecrypt(
    { key: privateKeyPem, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" },
    wrapped,
  );
  if (key.length !== 32) throw new Error("Unwrapped AES key must be 32 bytes.");
  const decipher = crypto.createDecipheriv("aes-256-cbc", key, iv);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
}

function readObject(text) {
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Env request must be a JSON object.");
  for (const key of Object.keys(parsed)) {
    if (!ALLOWED.has(key)) throw new Error("Env key is not allowlisted: " + key);
    if (typeof parsed[key] !== "string") throw new Error("Env value must be a string: " + key);
  }
  return parsed;
}

function collectUpdates(requestDir, privateKeyPem, ledger, current) {
  const applied = new Set(String(ledger || "").split(/\n/).map((line) => line.trim()).filter(Boolean));
  const updates = new Map();
  const names = fs.readdirSync(requestDir).filter((name) => name.endsWith(".enc.json") || name.endsWith(".plain.json")).sort();
  const pending = [];
  for (const name of names) {
    if (applied.has(name)) continue;
    const raw = fs.readFileSync(path.join(requestDir, name), "utf8");
    const jsonText = name.endsWith(".enc.json") ? decryptRequest(privateKeyPem, JSON.parse(raw)) : raw;
    const object = readObject(jsonText);
    for (const [key, value] of Object.entries(object)) {
      if (value === "__generate_hex32__") {
        const existing = current.get(key);
        if (existing) continue;
        updates.set(key, crypto.randomBytes(32).toString("hex"));
      } else {
        updates.set(key, value);
      }
    }
    pending.push(name);
  }
  return { updates, pending };
}

function main(argv = process.argv.slice(2)) {
  const [requestDir, privateKeyPath, ledgerPath, envPath] = argv;
  if (!requestDir || !privateKeyPath || !ledgerPath || !envPath) {
    throw new Error("Usage: apply-env-requests.cjs <request-dir> <private.pem> <ledger> <env-file>");
  }
  const envText = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8") : "";
  const current = parseEnv(envText).values;
  const ledger = fs.existsSync(ledgerPath) ? fs.readFileSync(ledgerPath, "utf8") : "";
  const privateKeyPem = fs.readFileSync(privateKeyPath, "utf8");
  const { updates, pending } = collectUpdates(requestDir, privateKeyPem, ledger, current);
  if (!pending.length) {
    console.log("No new env requests.");
    return;
  }
  fs.writeFileSync(envPath, upsertEnv(envText, updates), { mode: 0o600 });
  console.log("Updated env keys: " + [...updates.keys()].join(", "));
  console.log("Pending request files: " + pending.join(", "));
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Env request failed.");
    process.exit(1);
  }
}

module.exports = { ALLOWED, collectUpdates, decryptRequest, formatValue, parseEnv, readObject, upsertEnv };
