/**
 * Hide each horse's own catalog page and compare it with a page built from relatives.
 * One run uses the first relative. Another uses every relative on the row.
 * Usage: node scripts/catalog-family-accuracy.cjs /tmp/family-sample.json
 * OBS links are read from the current sale-id file, then the older month/year file.
 * A row may set text (already extracted) or kind "digital" for a Fasig Digital entry.
 */
const fs = require("node:fs");
const { extractPdfText } = require("../dist/lib/auction/pdfText");
const { buildOwnCatalog } = require("../dist/lib/auction/catalogBuild");
const { obsCatalogCandidates } = require("../dist/lib/auction/obsUrls");
const { digitalEntryFrom } = require("../dist/lib/auction/fasigDigital");
const { compareCatalogPages, composeFromRelatives } = require("../dist/lib/auction/catalogCompare");

const SUPPLIED = {
  full_sibling: ["sire", "dam-1", "dam-2", "dam-3", "dam-4", "produce"],
  maternal_half: ["dam-1", "dam-2", "dam-3", "dam-4", "produce"],
  paternal_half: ["sire"],
  dam: ["dam-1", "dam-2", "dam-3", "dam-4", "produce"],
};

const cache = new Map();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function pdfText(url) {
  if (cache.has(url)) return cache.get(url);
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
    if (/digital\.fasigtipton\.com/i.test(candidate) || bytes.subarray(0, 4).toString("latin1") !== "%PDF") {
      const listing = digitalEntryFrom(bytes.toString("utf8"));
      const text = listing?.callout || "";
      const got = text.length >= 40 ? { text, url: candidate } : { error: "no text", url: candidate };
      cache.set(url, got);
      return got;
    }
    const text = await extractPdfText(bytes, 500_000);
    const got = text && text.length >= 80 ? { text, url: candidate } : { error: "no text", url: candidate };
    cache.set(url, got);
    return got;
  }
  const got = { error: last, url: urls[0] };
  cache.set(url, got);
  return got;
}

function relativesOf(row) {
  if (Array.isArray(row.relatives) && row.relatives.length) return row.relatives;
  if (!row.rel_url) return [];
  return [{
    url: row.rel_url,
    text: row.rel_text,
    sire: row.rel_sire,
    dam: row.rel_dam,
    hip: row.rel_hip,
    sale: row.rel_sale,
    year: row.rel_year,
    relation: row.relation,
  }];
}

async function loadText(item) {
  if (item.text && item.text.length >= 40) return { text: item.text, url: item.url || "" };
  if (!item.url) return { error: "no url" };
  const got = await pdfText(item.url);
  if (!got.error) await sleep(200);
  return got;
}

function familyFrom(rel, file) {
  return {
    relation: rel.relation || "maternal_half",
    name: "",
    sire: rel.sire || "",
    dam: rel.dam || "",
    sourceUrl: file.url,
    sourceDate: rel.year ? String(rel.year) : "",
    sortDate: rel.year ? `${rel.year}-01` : "",
    sale: rel.sale || "",
    hip: String(rel.hip || ""),
    foalingYear: rel.year ?? null,
    sections: buildOwnCatalog(file.text, { name: "", sourceUrl: file.url, fetchedAt: rel.year ? `${rel.year}-01-01` : "2019-01-01" }).sections,
    bracket: buildOwnCatalog(file.text, { name: "", sourceUrl: file.url, fetchedAt: "2019-01-01" }).bracket,
  };
}

function tally(results, key) {
  const byHouse = {};
  const bySection = {};
  const misses = [];
  for (const row of results) {
    byHouse[row.house] ??= { compared: 0, unread: 0, exact: 0, updated: 0, wrong: 0, missing: 0 };
    const scores = row[key];
    if (!scores) {
      byHouse[row.house].unread += 1;
      misses.push({ house: row.house, sale: row.sale, hip: row.hip, status: row.status, url: row.url });
      continue;
    }
    byHouse[row.house].compared += 1;
    for (const score of scores) {
      byHouse[row.house][score.verdict] += 1;
      bySection[score.id] ??= { exact: 0, updated: 0, wrong: 0, missing: 0 };
      bySection[score.id][score.verdict] += 1;
      if (score.verdict === "wrong" || score.verdict === "missing") {
        misses.push({
          house: row.house,
          sale: row.sale,
          hip: row.hip,
          section: score.id,
          verdict: score.verdict,
          book: score.book.slice(0, 140),
          composed: score.composed.slice(0, 140),
        });
      }
    }
  }
  return { byHouse, bySection, misses };
}

async function one(row) {
  const ownFile = await loadText(row);
  if (ownFile.error) return { ...row, status: ownFile.error };
  const loaded = [];
  for (const rel of relativesOf(row)) {
    const file = await loadText(rel);
    if (file.error) continue;
    const built = buildOwnCatalog(file.text, { name: "", sourceUrl: file.url, fetchedAt: rel.year ? `${rel.year}-01-01` : "2019-01-01" });
    loaded.push({
      rel,
      source: {
        relation: rel.relation || "maternal_half",
        name: "",
        sire: rel.sire || "",
        dam: rel.dam || "",
        sourceUrl: file.url,
        sourceDate: rel.year ? String(rel.year) : "",
        sortDate: rel.year ? `${rel.year}-01` : "",
        sale: rel.sale || "",
        hip: String(rel.hip || ""),
        foalingYear: rel.year ?? null,
        sections: built.sections,
        bracket: built.bracket,
      },
    });
  }
  if (!loaded.length) return { ...row, status: "no relative" };
  const own = buildOwnCatalog(ownFile.text, { name: row.name || "", sourceUrl: ownFile.url || row.url || "", fetchedAt: "2020-01-01T00:00:00.000Z" });
  const score = (sources) => {
    const composed = composeFromRelatives(own, sources, { sire: row.sire, dam: row.dam, name: row.name || "" });
    const allowed = new Set(sources.flatMap((source) => SUPPLIED[source.relation] || []));
    return compareCatalogPages(own, composed).filter((item) => allowed.has(item.id));
  };
  return {
    house: row.house,
    sale: row.sale,
    hip: row.hip,
    status: "compared",
    relatives: loaded.length,
    one: score([loaded[0].source]),
    all: score(loaded.map((item) => item.source)),
  };
}

async function main() {
  const sample = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
  const results = [];
  for (const row of sample) {
    try {
      results.push(await one(row));
    } catch (error) {
      results.push({ house: row.house, sale: row.sale, hip: row.hip, url: row.url, status: "error", detail: String(error.message || error).slice(0, 160) });
    }
    process.stderr.write(`${results.length}/${sample.length} ${row.house} ${row.hip} ${results.at(-1).status} rels ${results.at(-1).relatives || 0}\n`);
  }
  console.log(JSON.stringify({ one: tally(results, "one"), all: tally(results, "all") }, null, 2));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
