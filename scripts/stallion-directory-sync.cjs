#!/usr/bin/env node
/**
 * Dry-run stallion directory sync. Reads the public Stayblz directory and, when given,
 * a local permissioned roster. Never writes to the database.
 *
 *   npm run build && node scripts/stallion-directory-sync.cjs --counts
 *   npm run build && node scripts/stallion-directory-sync.cjs --file roster.json --out /tmp/stallion-gap
 *
 * BloodHorse and Stallion e-Search are not fetched. Their terms forbid automated copying.
 */
const fs = require("node:fs");
const path = require("node:path");

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const value = (name, fallback = "") => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : fallback;
};

if (flag("yes") || flag("write")) {
  console.error("This script is dry-run only. It does not write stallions. Post an approved file to POST /api/stallions/import after review.");
  process.exit(2);
}

const origin = value("origin", "https://stayblz-app.com");
const file = value("file");
const outDir = value("out", "");

async function loadListed() {
  const rows = [];
  let page = 0;
  let facets = null;
  for (;;) {
    const url = `${origin.replace(/\/$/, "")}/api/public/stallions?page=${page}`;
    const response = await fetch(url, { headers: { "user-agent": "StayblzStallionImport/1.0", accept: "application/json" } });
    if (!response.ok) throw new Error(`Stayblz directory answered ${response.status}`);
    const body = await response.json();
    if (page === 0) facets = body.facets ?? null;
    for (const horse of body.stallions ?? []) {
      rows.push({
        name: horse.name,
        breed: horse.breed,
        foaled: horse.foaled ?? null,
        registration: horse.registration ?? "",
        sire: horse.sire ?? "",
        dam: horse.dam ?? "",
        farm: horse.farm ?? "",
        source: horse.source ?? "",
        sourceUrl: horse.sourceUrl ?? "",
        unclaimed: horse.unclaimed === true,
      });
    }
    if (!body.more) break;
    page += 1;
  }
  return { rows, facets };
}

function loadFile(filePath) {
  const raw = fs.readFileSync(filePath, "utf8");
  if (filePath.endsWith(".csv")) {
    throw new Error("Pass a JSON file of stallion rows. CSV can be posted later through the existing import.");
  }
  const parsed = JSON.parse(raw);
  const rows = Array.isArray(parsed) ? parsed : parsed.rows;
  if (!Array.isArray(rows)) throw new Error("The file needs a rows array.");
  return rows;
}

async function main() {
  const { compareDirectory, directoryHostBlocked } = require("../dist/lib/stallionDirectorySync");
  if (file) {
    const sample = fs.readFileSync(file, "utf8").slice(0, 4000);
    if (/https?:\/\/[^"'\\\s]*(bloodhorse\.com|stallionesearch\.com|stallionregister\.com)/i.test(sample)) {
      console.error("The roster file points at BloodHorse or Stallion e-Search. Those sources need written permission before their pages are copied.");
      process.exit(2);
    }
  }
  const listed = await loadListed();
  const breeds = Object.fromEntries((listed.facets?.breeds ?? []).map((item) => [item.value, item.count]));
  const summary = {
    stayblz: {
      total: listed.rows.length,
      thoroughbred: breeds.thoroughbred ?? listed.rows.filter((row) => row.breed === "thoroughbred").length,
      quarter_horse: breeds.quarter_horse ?? listed.rows.filter((row) => row.breed === "quarter_horse").length,
    },
    sourcesBlocked: [
      {
        name: "BloodHorse Stallion Register",
        url: "https://www.bloodhorse.com/stallion-register/SearchResults",
        reason: "Terms of Use forbid robots, spiders, and scraping without express written permission. Public search heading on 2026-12-24: 1211 stallions.",
      },
      {
        name: "Stallion e-Search",
        url: "https://www.stallionesearch.com/stallions",
        reason: "Terms of Use require manual access and forbid storing directory content for other than personal use without written permission.",
      },
    ],
  };
  if (file) {
    const incoming = loadFile(file);
    for (const row of incoming) {
      if (row.sourceUrl && directoryHostBlocked(String(row.sourceUrl))) {
        console.error(`Row source is a blocked directory: ${row.sourceUrl}`);
        process.exit(2);
      }
    }
    summary.gap = compareDirectory(listed.rows, incoming);
  }
  const text = JSON.stringify(summary, null, 2);
  if (outDir) {
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, "stallion-directory-gap.json"), text);
  }
  process.stdout.write(text + "\n");
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
