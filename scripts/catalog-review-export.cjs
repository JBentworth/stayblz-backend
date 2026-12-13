/**
 * Writes rebuilt pages beside the source catalog page image for a manual check.
 * Usage: node scripts/catalog-review-export.cjs /path/to/catalog.pdf /path/to/out
 * Does not write to the database.
 */
const { execFileSync } = require("node:child_process");
const { mkdirSync, writeFileSync, readFileSync } = require("node:fs");
const path = require("node:path");
const {
  buildShift,
  catalogDate,
  conflictRate,
  damIdentity,
  familyBlocks,
  reviewHtml,
  sha256Text,
  whitespaceNorm,
} = require("../dist/lib/auction/catalogFamily");

const pdf = process.argv[2];
const out = process.argv[3] || path.join(process.cwd(), "catalog-review");
if (!pdf) {
  console.error("Pass the catalog PDF path.");
  process.exit(1);
}

const text = execFileSync("pdftotext", ["-layout", pdf, "-"], { maxBuffer: 80_000_000 }).toString("utf8");
const rawPages = text.split("\f");
const pages = [];
rawPages.forEach((pageText, index) => {
  if (!/\n\s*1st dam\b/i.test(pageText) || !/\n\s*2nd dam\b/i.test(pageText)) return;
  const dam = damIdentity(pageText);
  if (!dam) return;
  pages.push({
    pdfPage: index + 1,
    sale: "catalog",
    hip: (pageText.match(/\b(\d{1,4})\s*$/m) || ["", String(index + 1)])[1],
    url: `file://${pdf}#page=${index + 1}`,
    sha256: sha256Text(pageText),
    date: catalogDate(pageText) || "2025-08",
    text: pageText,
    emphasisKnown: false,
    name: dam.name,
  });
});

const daybrake = pages.find((page) => /Daybrake/.test(page.text) && /Perfect Practice/.test(page.text));
const picked = [];
if (daybrake) picked.push(daybrake);
for (const page of pages) {
  if (picked.length >= 25) break;
  if (picked.includes(page)) continue;
  picked.push(page);
}

mkdirSync(out, { recursive: true });
const built = [];
for (const page of picked) {
  const dam = damIdentity(page.text);
  const horse = {
    name: dam.name.replace(/\s+SI\s*\d{2,3}\b/i, "").trim(),
    sex: "mare",
    year: dam.year,
    sire: dam.by,
    dam: dam.secondDam,
  };
  const result = buildShift([page], horse, []);
  if (result.blocked) continue;
  const png = `src-${page.pdfPage}.png`;
  execFileSync("pdftoppm", ["-png", "-f", String(page.pdfPage), "-l", String(page.pdfPage), "-r", "72", "-singlefile", pdf, path.join(out, `src-${page.pdfPage}`)]);
  writeFileSync(path.join(out, `${page.pdfPage}.html`), reviewHtml(result, png));
  const source = familyBlocks(page.text);
  const first = result.sections.find((section) => section.role === "1st");
  const matched = first ? whitespaceNorm(first.text) === whitespaceNorm(source.second) : false;
  built.push({ pdfPage: page.pdfPage, horse: horse.name, matched, asOf: result.asOfLabel });
}

const rate = conflictRate(pages);
const summary = { pages: pages.length, exported: built.length, includesDaybrake: built.some((row) => row.horse === "Perfect Practice"), conflictRate: rate, built };
writeFileSync(path.join(out, "summary.json"), JSON.stringify(summary, null, 2));
console.log(JSON.stringify({ pages: summary.pages, exported: summary.exported, includesDaybrake: summary.includesDaybrake, conflictRate: rate }));
