/**
 * Pulls sires and dams of racehorses from Wikidata (P22 father, P25 mother, CC0).
 *   node scripts/wikidata-pedigree.cjs --dry-run
 * Dry-run prints the query and does not call Wikidata or write. A live run is one request.
 */
const dry = process.argv.includes("--dry-run");

async function main() {
  if (dry) {
    console.log(JSON.stringify({ dryRun: true, source: "wikidata", writes: false, properties: ["P22", "P25"] }));
    return;
  }
  const { WIKIDATA_AGENT, WIKIDATA_QUERY, horsesFromWikidata, wikidataPedigree, savePedigree } = require("../dist/lib/pedigree");
  if ((process.env.FEATURE_PEDIGREE_DB ?? "").trim() !== "on") {
    console.error("FEATURE_PEDIGREE_DB is not on. Nothing was written.");
    process.exit(1);
  }
  const url = "https://query.wikidata.org/sparql?format=json&query=" + encodeURIComponent(WIKIDATA_QUERY);
  const response = await fetch(url, { headers: { Accept: "application/sparql-results+json", "User-Agent": WIKIDATA_AGENT } });
  if (!response.ok) throw new Error(`wikidata_${response.status}`);
  const horses = horsesFromWikidata(await response.json()).map(wikidataPedigree).filter(Boolean);
  let saved = 0;
  for (const horse of horses) if (await savePedigree(horse)) saved += 1;
  console.log(JSON.stringify({ saved }));
}

main().catch((error) => {
  console.error(String(error.message || "wikidata seed failed").slice(0, 180));
  process.exit(1);
});
