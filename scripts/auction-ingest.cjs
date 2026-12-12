#!/usr/bin/env node
/**
 * Read one auction sale into the archive.
 *
 *   npm run auction:ingest -- --dry --source obs --year 2026 --sale 147 --name "OBS Winter Mixed" --hips 83
 *       Real catalog sites, throwaway database, files under /tmp/stayblz-auction-dry. Nothing is saved to Supabase.
 *   npm run auction:ingest -- --yes --source obs --year 2026 --sale 147 --name "OBS Winter Mixed" --results https://obscatalog.com/...
 *       Writes to the database in .env (SUPABASE_URL / SUPABASE_SECRET_KEY). PDFs and photos go to the private buckets.
 *
 * --source obs|robinglenn|heritage|keeneland|fasig
 * --year --sale (OBS sale id, Heritage code, Keeneland code) --name
 * --results URL --hips 83,84 --max-hips N --start YYYY-MM-DD --end YYYY-MM-DD --refresh
 * Robinglenn: --house ruidoso|los-alamitos|tqha --cat 3046 --uid <uuid>
 * Fasig-Tipton: --mmdd 0115
 * Add --yes only when you mean the database in .env. This script never prints keys.
 */
const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const value = (name, fallback = "") => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : fallback;
};
const dry = flag("dry");
if (!dry && !flag("yes")) {
  console.error("Add --dry (in-memory database, files under /tmp) or --yes (writes to the database in .env).");
  process.exit(2);
}
if (dry) {
  process.env.SUPABASE_URL = "http://127.0.0.1:1";
  process.env.SUPABASE_SECRET_KEY = "offline-check";
  process.env.NODE_ENV = "test";
}
require("dotenv").config({ path: require("node:path").join(__dirname, "..", ".env") });

async function main() {
  const { supabase } = require("../dist/lib/supabase");
  const { parseIngestRequest, ingestSale } = require("../dist/lib/auction/ingest");
  const { directoryAuctionStore, setAuctionStore } = require("../dist/lib/auction/storage");
  let database;
  if (dry) {
    database = await require("../tests/support/pgrest.cjs").installDatabase(supabase);
    setAuctionStore(directoryAuctionStore("/tmp/stayblz-auction-dry"));
    console.log("Dry run: in-memory database, files in /tmp/stayblz-auction-dry.");
  } else {
    console.log(`Writing to ${new URL(process.env.SUPABASE_URL).host}`);
  }
  const hips = value("hips");
  const parsed = parseIngestRequest({
    source: value("source", "obs"),
    year: Number(value("year")),
    saleId: value("sale"),
    sale: value("sale"),
    saleCode: value("sale"),
    name: value("name"),
    resultsUrl: value("results"),
    hips: hips ? hips.split(",") : undefined,
    maxHips: value("max-hips") ? Number(value("max-hips")) : undefined,
    startDate: value("start") || undefined,
    endDate: value("end") || undefined,
    refresh: flag("refresh"),
    house: value("house"),
    catId: value("cat"),
    uid: value("uid"),
    mmdd: value("mmdd"),
  });
  if ("error" in parsed) {
    console.error(parsed.error);
    process.exit(2);
  }
  const started = Date.now();
  const summary = await ingestSale(parsed.value);
  const { messages, ...counts } = summary;
  console.log(JSON.stringify(counts, null, 2));
  for (const message of messages) console.log(`  ${message}`);
  console.log(`Finished in ${Math.round((Date.now() - started) / 1000)}s.`);
  if (database) await database.close();
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : "The ingest stopped.");
  process.exit(1);
});
