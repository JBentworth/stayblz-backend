/**
 * Counts catalog pages as ok, emphasis-unknown, or blocked, and counts lines that are not in the source.
 * Fixture mode does not use the database. Owner mode reads owner_horses when the API env is present.
 * node scripts/catalog-accuracy-coverage.cjs
 * Does not write to the database.
 */
const { readdirSync, readFileSync } = require("node:fs");
const path = require("node:path");
const { buildOwnCatalog, applyBlackType, publishCatalog, normalizeCatalogText } = require("../dist/lib/auction/catalogBuild");
const { extractPdfText } = require("../dist/lib/auction/pdfText");
const { catalogFontSpans } = require("../dist/lib/auction/pdfEmphasis");

function words(text) {
  return text.toLowerCase().replace(/([a-z])-\s+(?=[a-z])/g, "$1").split(/[^a-z0-9']+/).filter((word) => word.length >= 4);
}

function wrongLines(page, source) {
  if (page.status === "blocked") return [];
  const sourceWords = words(normalizeCatalogText(source));
  const wrong = [];
  for (const section of page.sections) {
    if (!section.text.trim() || section.missing) continue;
    if (page.status === "emphasis-unknown") {
      for (const line of section.lines) {
        if (line.spans.some((span) => span.bold && /[A-Za-z]{3}/.test(span.text))) wrong.push(line.text.slice(0, 80));
      }
    }
    const need = words(section.text);
    let at = 0;
    for (const word of sourceWords) {
      if (word === need[at]) at += 1;
      if (at === need.length) break;
    }
    if (need.length && at < need.length) wrong.push(section.id);
  }
  return wrong;
}

function classify(text, name, fonts = null) {
  const built = publishCatalog(applyBlackType(buildOwnCatalog(text, {
    name,
    sourceUrl: "https://example.com/fixture",
    fetchedAt: "2026-12-16T00:00:00.000Z",
    sale: {
      sale: "Fixture",
      hip: "1",
      date: "2026-12-16",
      price: "",
      buyer: "",
      consignor: "",
      inFoalTo: "",
      sourceUrl: "https://example.com/fixture",
      fetchedAt: "2026-12-16T00:00:00.000Z",
    },
  }), fonts));
  return { status: built.status, wrong: wrongLines(built, text).length };
}

async function fixtures() {
  const dir = path.join("tests", "fixtures", "catalog");
  const counts = { ok: 0, "emphasis-unknown": 0, blocked: 0, wrongLines: 0, pages: 0 };
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".txt") && !name.endsWith(".pdf")) continue;
    let text = "";
    let fonts = null;
    if (name.endsWith(".pdf")) {
      const body = readFileSync(path.join(dir, name));
      text = await extractPdfText(body);
      fonts = await catalogFontSpans(body).catch(() => null);
    } else {
      text = readFileSync(path.join(dir, name), "utf8");
    }
    if (!/\b1st dam\b/i.test(text) && !/\bBy [A-Z]/.test(text)) continue;
    const row = classify(text, name, fonts);
    counts.pages += 1;
    counts[row.status] = (counts[row.status] || 0) + 1;
    counts.wrongLines += row.wrong;
  }
  return counts;
}

async function ownerHorses() {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SECRET_KEY) return { available: false, reason: "no database env" };
  const { supabase } = require("../dist/lib/supabase");
  const found = await supabase.from("owner_horses").select("id,name,sire,dam,foaled_year").limit(500);
  if (found.error) return { available: false, reason: "owner_horses could not be read" };
  return { available: true, horses: (found.data ?? []).length };
}

async function main() {
  const coverage = await fixtures();
  const owners = await ownerHorses();
  console.log(JSON.stringify({
    fixtures: coverage,
    counts: { ok: coverage.ok, note: coverage["emphasis-unknown"], blocked: coverage.blocked, wrongLines: coverage.wrongLines, pages: coverage.pages },
    ownerHorses: owners,
  }, null, 2));
  if (coverage.wrongLines !== 0) process.exitCode = 1;
}

main();
