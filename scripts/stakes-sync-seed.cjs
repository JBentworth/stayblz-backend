/**
 * Load stakes sources from a JSON list of { track_slug, url, source_type, title }.
 * Prints the list and stops unless --yes is passed. Does not turn the flag on.
 *
 *   node scripts/stakes-sync-seed.cjs sources.json
 *   node scripts/stakes-sync-seed.cjs sources.json --yes
 */
const fs = require("node:fs");
const { blockedSourceUrl } = require("../dist/lib/stakesSyncParse");

const file = process.argv[2];
if (!file) {
  console.error("Pass a JSON file.");
  process.exit(1);
}
const rows = JSON.parse(fs.readFileSync(file, "utf8"));
if (!Array.isArray(rows)) {
  console.error("The file must be a list.");
  process.exit(1);
}
for (const row of rows) {
  const slug = String(row.track_slug ?? "");
  const type = String(row.source_type ?? "");
  const title = String(row.title ?? "").trim();
  const blocked = blockedSourceUrl(String(row.url ?? ""));
  if (!/^[a-z0-9-]{2,80}$/.test(slug) || (type !== "pdf" && type !== "page") || !title || blocked) {
    console.error("Bad row", row, blocked ?? "");
    process.exit(1);
  }
}
console.log(JSON.stringify(rows, null, 2));
if (!process.argv.includes("--yes")) {
  console.log("Dry run. Pass --yes to insert these sources.");
  process.exit(0);
}

async function main() {
  const { supabase } = require("../dist/lib/supabase");
  for (const row of rows) {
    const { error } = await supabase.from("stakes_sources").insert({
      track_slug: row.track_slug,
      url: row.url,
      source_type: row.source_type,
      title: row.title,
    });
    if (error) throw error;
    console.log("inserted", row.track_slug, row.url);
  }
}

main().catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});
