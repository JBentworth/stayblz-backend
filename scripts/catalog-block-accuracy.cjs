/**
 * Compare a page built from a catalog file with the same page composed from sire and dam blocks.
 * Usage: node scripts/catalog-block-accuracy.cjs /tmp/catalog-sample.json
 * OBS links stored as year/monthoverl/hip.pdf are read from month/year/hip.PDF.
 */
process.env.SUPABASE_URL = process.env.SUPABASE_URL || "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY || "test-only";
const fs = require("node:fs");
const { extractPdfText } = require("../dist/lib/auction/pdfText");
const { buildOwnCatalog } = require("../dist/lib/auction/catalogBuild");
const { blocksFromCatalog, composeFromBlocks } = require("../dist/lib/auction/catalogBlocks");

function obsUrl(url) {
  const match = url.match(/obscatalog\.com\/(\d{4})\/([a-z]+)overl\/(\d+)\.pdf/i);
  return match ? `https://obscatalog.com/${match[2]}/${match[1]}/${match[3]}.PDF` : url;
}

function texts(page) {
  const out = {};
  for (const section of page?.sections ?? []) {
    if (section.text?.trim()) out[section.id] = section.text.replace(/\s+/g, " ").trim();
  }
  return out;
}

async function one(row) {
  const url = obsUrl(row.url);
  const response = await fetch(url, { signal: AbortSignal.timeout(20000) });
  if (!response.ok) return { ...row, status: `http ${response.status}` };
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.subarray(0, 4).toString("latin1") !== "%PDF") return { ...row, status: "not a pdf" };
  const text = await extractPdfText(bytes, 500_000);
  if (!text || text.length < 80) return { ...row, status: "no text" };
  const built = buildOwnCatalog(text, { name: "", sourceUrl: url, fetchedAt: "2020-01-01T00:00:00.000Z" });
  const blocks = blocksFromCatalog(built, { sire: row.sire, dam: row.dam });
  if (!blocks.sire && !blocks.dams.length) return { ...row, status: "no sections", sections: {} };
  const composed = composeFromBlocks({ sire: row.sire, dam: row.dam, own: null, sireBlock: blocks.sire, damBlocks: blocks.dams });
  const original = texts(built);
  const again = texts(composed);
  const ids = [...new Set([...Object.keys(original), ...Object.keys(again)])].filter((id) => /^(sire|dam-|produce)/.test(id));
  const misses = [];
  for (const id of ids) {
    if (original[id] && again[id] === original[id]) continue;
    if (!original[id]) continue;
    misses.push(id);
  }
  const inBook = {};
  const flat = text.replace(/\s+/g, " ");
  for (const id of ids) {
    const slice = (original[id] || "").slice(0, 80);
    inBook[id] = slice.length > 20 ? flat.includes(slice.slice(0, 40)) : null;
  }
  return { ...row, status: misses.length ? "miss" : "pass", misses, inBook, sections: ids };
}

async function main() {
  const sample = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
  const results = [];
  for (const row of sample) {
    try {
      results.push(await one(row));
    } catch (error) {
      results.push({ ...row, status: "error", detail: String(error.message || error).slice(0, 160) });
    }
    process.stderr.write(`${results.length}/${sample.length} ${row.house} ${row.hip} ${results.at(-1).status}\n`);
  }
  const byHouse = {};
  const bySection = {};
  for (const row of results) {
    byHouse[row.house] ??= { pass: 0, miss: 0, other: 0 };
    if (row.status === "pass") byHouse[row.house].pass += 1;
    else if (row.status === "miss") byHouse[row.house].miss += 1;
    else byHouse[row.house].other += 1;
    for (const id of row.sections ?? []) {
      bySection[id] ??= { pass: 0, miss: 0 };
      if ((row.misses ?? []).includes(id)) bySection[id].miss += 1;
      else bySection[id].pass += 1;
    }
  }
  console.log(JSON.stringify({ byHouse, bySection, results: results.filter((row) => row.status !== "pass") }, null, 2));
}

main();
