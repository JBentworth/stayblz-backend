/**
 * Hide each horse's own catalog page, build a page from one other indexed relative, and compare.
 * Usage: node scripts/catalog-family-accuracy.cjs /tmp/family-sample.json
 * OBS links are read from the current sale-id file, then the older month/year file.
 */
const fs = require("node:fs");
const { extractPdfText } = require("../dist/lib/auction/pdfText");
const { buildOwnCatalog } = require("../dist/lib/auction/catalogBuild");
const { obsCatalogCandidates } = require("../dist/lib/auction/obsUrls");
const { compareCatalogPages, composeFromRelatives } = require("../dist/lib/auction/catalogCompare");

const SUPPLIED = {
  full_sibling: ["sire", "dam-1", "dam-2", "dam-3", "dam-4", "produce"],
  maternal_half: ["dam-1", "dam-2", "dam-3", "dam-4", "produce"],
  paternal_half: ["sire"],
  dam: ["dam-1", "dam-2", "dam-3", "dam-4", "produce"],
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function pdfText(url) {
  const urls = /obscatalog\.com/i.test(url) ? obsCatalogCandidates(url) : [url];
  let last = "no response";
  for (const candidate of urls) {
    const response = await fetch(candidate, {
      headers: { "User-Agent": "StayblzArchiveBot/1.0 (+https://stayblz-app.com)" },
      signal: AbortSignal.timeout(25000),
    });
    if (!response.ok) {
      last = `http ${response.status}`;
      continue;
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.subarray(0, 4).toString("latin1") !== "%PDF") return { error: "not a pdf", url: candidate };
    const text = await extractPdfText(bytes, 500_000);
    if (!text || text.length < 80) return { error: "no text", url: candidate };
    return { text, url: candidate };
  }
  return { error: last, url: urls[0] };
}

async function one(row) {
  const ownFile = await pdfText(row.url);
  if (ownFile.error) return { ...row, status: ownFile.error, scores: [] };
  await sleep(300);
  const relFile = await pdfText(row.rel_url);
  if (relFile.error) return { ...row, status: `relative ${relFile.error}`, scores: [] };
  const own = buildOwnCatalog(ownFile.text, { name: "", sourceUrl: ownFile.url, fetchedAt: "2020-01-01T00:00:00.000Z" });
  const relative = buildOwnCatalog(relFile.text, { name: "", sourceUrl: relFile.url, fetchedAt: row.rel_year ? `${row.rel_year}-01-01` : "2019-01-01" });
  const family = [{
    relation: row.relation,
    name: "",
    sire: row.rel_sire,
    dam: row.rel_dam,
    sourceUrl: relFile.url,
    sourceDate: String(row.rel_year || ""),
    sortDate: row.rel_year ? `${row.rel_year}-01` : "",
    sale: row.rel_sale,
    hip: String(row.rel_hip),
    foalingYear: row.rel_year,
    sections: relative.sections,
    bracket: relative.bracket,
  }];
  const composed = composeFromRelatives(own, family, { sire: row.sire, dam: row.dam });
  const allowed = new Set(SUPPLIED[row.relation] || []);
  const scores = compareCatalogPages(own, composed).filter((score) => allowed.has(score.id));
  return { ...row, status: "compared", readUrl: ownFile.url, scores };
}

async function main() {
  const sample = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
  const results = [];
  for (const row of sample) {
    try {
      results.push(await one(row));
    } catch (error) {
      results.push({ ...row, status: "error", detail: String(error.message || error).slice(0, 160), scores: [] });
    }
    process.stderr.write(`${results.length}/${sample.length} ${row.house} ${row.hip} ${results.at(-1).status}\n`);
    await sleep(300);
  }
  const byHouse = {};
  const bySection = {};
  const misses = [];
  for (const row of results) {
    byHouse[row.house] ??= { compared: 0, unread: 0, exact: 0, updated: 0, wrong: 0, missing: 0 };
    if (row.status !== "compared") {
      byHouse[row.house].unread += 1;
      misses.push({ house: row.house, sale: row.sale, hip: row.hip, sire: row.sire, dam: row.dam, status: row.status, url: row.url });
      continue;
    }
    byHouse[row.house].compared += 1;
    for (const score of row.scores) {
      byHouse[row.house][score.verdict] += 1;
      bySection[score.id] ??= { exact: 0, updated: 0, wrong: 0, missing: 0 };
      bySection[score.id][score.verdict] += 1;
      if (score.verdict === "wrong" || score.verdict === "missing") {
        misses.push({
          house: row.house,
          sale: row.sale,
          hip: row.hip,
          relation: row.relation,
          section: score.id,
          verdict: score.verdict,
          book: score.book.slice(0, 180),
          composed: score.composed.slice(0, 180),
        });
      }
    }
  }
  console.log(JSON.stringify({ byHouse, bySection, misses }, null, 2));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
