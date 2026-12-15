// Puts right the hip-index rows of Keeneland's mixed sales, which were saved as "Name, year" | sire with the dam lost.
// The dam comes from each horse's own page in the public sale book, and only when that page agrees on the sire and year.
//
//   node scripts/catalog-mixed-sales-repair.cjs                 dry run: reads, counts, changes nothing
//   node scripts/catalog-mixed-sales-repair.cjs --sale k424     one sale
//   node scripts/catalog-mixed-sales-repair.cjs --yes           saves the old rows to a file, then updates the .env database
//
// Needs pdftotext. Books are kept in CATALOG_BOOK_DIR (default: a temp folder) so a second run does not download them again.
require("../dist/lib/loadEnv");
const fs = require("node:fs");
const path = require("node:path");
const { tmpdir } = require("node:os");
const { execFileSync } = require("node:child_process");
const { supabase } = require("../dist/lib/supabase");
const { catalogFetch } = require("../dist/lib/auction/http");
const { catalogSubject } = require("../dist/lib/auction/catalogBuilt");
const { auctionNameKey, listedHorse } = require("../dist/lib/auction/facts");

const write = process.argv.includes("--yes");
const only = process.argv.includes("--sale") ? process.argv[process.argv.indexOf("--sale") + 1] : "";
const dir = process.env.CATALOG_BOOK_DIR || path.join(tmpdir(), "stayblz-catalog-books");
fs.mkdirSync(dir, { recursive: true });

async function swappedRows() {
  const rows = [];
  let after = "";
  for (;;) {
    let query = supabase.from("auction_hip_index").select("*").eq("house", "keeneland").order("id").limit(1000);
    if (after) query = query.gt("id", after);
    const page = await query;
    if (page.error) throw new Error("The hip index could not be read.");
    if (!page.data.length) return rows;
    after = page.data[page.data.length - 1].id;
    rows.push(...page.data.filter((row) => listedHorse(row) !== row && (!only || row.sale_code === only)));
  }
}

/** Every horse page in one book, by hip number. */
async function readBook(url) {
  const file = path.join(dir, url.replace(/^https:\/\//, "").replace(/[^A-Za-z0-9.]+/g, "_"));
  if (!fs.existsSync(file)) {
    const book = await catalogFetch(url);
    if (book.status !== 200 || book.body.subarray(0, 4).toString("latin1") !== "%PDF") return new Map();
    fs.writeFileSync(file, book.body);
  }
  const text = execFileSync("pdftotext", ["-raw", "-enc", "UTF-8", file, "-"], { maxBuffer: 200_000_000, stdio: ["ignore", "pipe", "ignore"] }).toString("utf8");
  const pages = new Map();
  for (const page of text.split("\f")) {
    const subject = catalogSubject(page);
    if (subject) pages.set(subject.hip, subject);
  }
  return pages;
}

/** The narrow list column cuts a long name short ("Cowboytakeme-", "Passage of"). The page prints all of it. */
function sameOrCut(listed, printed) {
  const [short, whole] = [auctionNameKey(listed), auctionNameKey(printed)];
  return short === whole || ((short.length >= 8 || /\w{4,}-$/.test(listed)) && whole.startsWith(short));
}

function repaired(row, subject) {
  const horse = listedHorse(row);
  if (!subject || !subject.sire || !subject.dam) return null;
  // Some rows ran the sire and the dam together: "Oscar Performance House of Dixie".
  const together = !horse.dam && auctionNameKey(horse.sire).startsWith(`${auctionNameKey(subject.sire)} `) && sameOrCut(horse.sire, `${subject.sire} ${subject.dam}`);
  if (!together && !sameOrCut(horse.sire, subject.sire)) return null;
  if (subject.year != null && subject.year !== horse.foaling_year) return null;
  if (horse.registered_name && subject.name && auctionNameKey(subject.name) !== auctionNameKey(horse.registered_name)) return null;
  if (horse.dam && !sameOrCut(horse.dam, subject.dam)) return null;
  const whole = (listed, printed) => (auctionNameKey(listed) === auctionNameKey(printed) ? listed : printed);
  const sire = whole(horse.sire, subject.sire);
  const dam = whole(horse.dam, subject.dam);
  return {
    ...horse,
    sire,
    dam,
    sire_key: auctionNameKey(sire).slice(0, 80),
    dam_key: auctionNameKey(dam).slice(0, 80),
    name_key: auctionNameKey(horse.registered_name).slice(0, 80),
    sex: subject.sex || row.sex,
  };
}

async function main() {
  const rows = await swappedRows();
  const bySale = new Map();
  for (const row of rows) bySale.set(row.sale_code, [...(bySale.get(row.sale_code) ?? []), row]);
  console.log(`${rows.length} rows to put right in ${bySale.size} sales.`);
  const ready = [];
  const left = [];
  for (const [sale, list] of [...bySale].sort()) {
    const pages = new Map();
    for (const url of [...new Set(list.map((row) => row.source_url))].sort()) {
      if (!/^https:\/\/secure\.keeneland\.com\/sales\/k\d{3}\/pdfs\/Book\d+\.pdf$/.test(url)) continue;
      const read = await readBook(url).catch((error) => (console.log(`  ${url}: ${error.message}`), new Map()));
      for (const [hip, subject] of read) pages.set(hip, subject);
    }
    const fixed = list.map((row) => repaired(row, pages.get(String(row.hip).toUpperCase()))).filter(Boolean);
    ready.push(...fixed);
    for (const row of list) {
      if (!repaired(row, pages.get(String(row.hip).toUpperCase()))) left.push(`${sale} hip ${row.hip}: ${row.sire} | ${row.dam}`);
    }
    console.log(JSON.stringify({ sale, rows: list.length, pagesRead: pages.size, repaired: fixed.length, sample: fixed.slice(0, 2).map((row) => `${row.hip} ${row.registered_name || "unnamed"} ${row.foaling_year}: ${row.sire} x ${row.dam}`) }));
  }
  console.log(`${ready.length} of ${rows.length} rows can be repaired. The rest keep their data and are shown the right way round, without a dam.`);
  if (left.length) console.log(`Left as they are:\n  ${left.join("\n  ")}`);
  if (!write) return console.log("Dry run: nothing was changed.");
  const ids = new Set(ready.map((row) => row.id));
  const backup = path.join(dir, `hip-index-before-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  fs.writeFileSync(backup, JSON.stringify(rows.filter((row) => ids.has(row.id))));
  console.log(`Old rows saved to ${backup}`);
  let saved = 0;
  for (let i = 0; i < ready.length; i += 250) {
    const result = await supabase.from("auction_hip_index").upsert(ready.slice(i, i + 250), { onConflict: "id" });
    if (result.error) throw new Error(`Stopped after ${saved} rows: ${result.error.message}`);
    saved += Math.min(250, ready.length - i);
  }
  console.log(`${saved} rows updated.`);
}

main().then(() => setTimeout(() => process.exit(0), 200), (error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
