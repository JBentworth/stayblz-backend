#!/usr/bin/env node
/**
 * Dry-run re-parse of published stallion stud fees from each listing's source URL.
 * Never writes to the database. BloodHorse and Stallion e-Search are not fetched.
 *
 *   npm run build && node scripts/stallion-fee-reverify.cjs --in /tmp/stayblz-stallions.json --out /tmp/stallion-fee-reverify.json
 */
const fs = require("node:fs");

const args = process.argv.slice(2);
const value = (name, fallback = "") => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : fallback;
};

if (args.includes("--yes") || args.includes("--write")) {
  console.error("This script is dry-run only. Apply the SQL migration after review.");
  process.exit(2);
}

const input = value("in");
const out = value("out", "");
const limit = Number(value("limit", "0")) || 0;
const delayMs = Number(value("delay", "250")) || 250;

async function loadRows() {
  if (input) return JSON.parse(fs.readFileSync(input, "utf8"));
  const origin = value("origin", "https://api.stayblz-app.com");
  const rows = [];
  for (let page = 0; ; page++) {
    const response = await fetch(`${origin.replace(/\/$/, "")}/api/public/stallions?page=${page}`, {
      headers: { "user-agent": "StayblzStallionFeeReverify/1.0", accept: "application/json" },
    });
    if (!response.ok) throw new Error(`Stayblz directory answered ${response.status}`);
    const body = await response.json();
    rows.push(...(body.stallions ?? []));
    if (!body.more) break;
  }
  return rows;
}

async function fetchPage(url) {
  const { assertDirectoryFetchAllowed } = require("../dist/lib/stallionDirectorySync");
  assertDirectoryFetchAllowed(url);
  const response = await fetch(url, {
    headers: { "user-agent": "StayblzStallionFeeReverify/1.0", accept: "text/html" },
    redirect: "follow",
  });
  const html = await response.text();
  return { status: response.status, html };
}

async function main() {
  const { parseStallionStudFee } = require("../dist/lib/stallionStudFee");
  const rows = (await loadRows()).filter((row) => row.listedBy === "stayblz" || row.unclaimed === true);
  const work = limit ? rows.slice(0, limit) : rows;
  const cache = new Map();
  const results = [];
  for (const row of work) {
    const sourceUrl = String(row.sourceUrl ?? "");
    const storedDollars = row.fee == null ? null : Math.round(Number(row.fee) / 100);
    let parsed = { feeDollars: null, status: "unverified", reason: "no source URL", seasonYear: null };
    let httpStatus = null;
    if (sourceUrl) {
      try {
        if (!cache.has(sourceUrl)) {
          cache.set(sourceUrl, await fetchPage(sourceUrl));
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
        const page = cache.get(sourceUrl);
        httpStatus = page.status;
        if (page.status >= 400) {
          parsed = { feeDollars: null, status: "unverified", reason: `source page answered ${page.status}`, seasonYear: null };
        } else {
          parsed = parseStallionStudFee(page.html, { name: row.name, sourceUrl });
        }
      } catch (error) {
        parsed = { feeDollars: null, status: "unverified", reason: error instanceof Error ? error.message : "fetch failed", seasonYear: null };
      }
    }
    const verifiedDollars = parsed.status === "priced" ? parsed.feeDollars : null;
    let action = "keep";
    if (storedDollars == null && verifiedDollars == null) action = "keep_private";
    else if (storedDollars === verifiedDollars) action = "keep";
    else if (verifiedDollars == null) action = "null";
    else action = "correct";
    results.push({
      id: row.id,
      name: row.name,
      farm: row.farm,
      sourceUrl,
      storedDollars,
      verifiedDollars,
      status: parsed.status,
      reason: parsed.reason,
      httpStatus,
      action,
    });
    process.stderr.write(`${action}\t${row.name}\t${storedDollars}\t${verifiedDollars}\n`);
  }
  const summary = {
    checked: results.length,
    keep: results.filter((row) => row.action === "keep" || row.action === "keep_private").length,
    correct: results.filter((row) => row.action === "correct").length,
    nulled: results.filter((row) => row.action === "null").length,
    results,
  };
  const text = JSON.stringify(summary, null, 2);
  if (out) fs.writeFileSync(out, text);
  else process.stdout.write(text + "\n");
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
