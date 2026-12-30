#!/usr/bin/env node
"use strict";

const fs = require("node:fs");

const KEY_RE = /^(FEATURE|ENABLE)_[A-Z0-9_]+$/;

function parseServerFlags(text) {
  const entries = [];
  const seen = new Set();
  const lines = String(text).split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (raw !== trimmed) {
      throw new Error(`invalid server flag on line ${i + 1}: ${raw}`);
    }
    const eq = raw.indexOf("=");
    if (eq <= 0) {
      throw new Error(`invalid server flag on line ${i + 1}: ${raw}`);
    }
    const key = raw.slice(0, eq);
    const value = raw.slice(eq + 1);
    if (!KEY_RE.test(key) || (value !== "on" && value !== "off")) {
      throw new Error(`invalid server flag on line ${i + 1}: ${raw}`);
    }
    if (seen.has(key)) {
      throw new Error(`duplicate server flag on line ${i + 1}: ${key}`);
    }
    seen.add(key);
    entries.push({ key, value });
  }

  if (entries.length === 0) {
    throw new Error("ops/server-flags.env has no FEATURE_ or ENABLE_ flags");
  }
  return entries;
}

function formatServerFlags(entries) {
  return entries.map(({ key, value }) => `${key}=${value}`).join("\n") + "\n";
}

module.exports = { KEY_RE, parseServerFlags, formatServerFlags };

if (require.main === module) {
  const file = process.argv[2];
  if (!file) {
    console.error("usage: node scripts/validate-server-flags.cjs <file>");
    process.exit(1);
  }
  try {
    const entries = parseServerFlags(fs.readFileSync(file, "utf8"));
    process.stdout.write(formatServerFlags(entries));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
