/**
 * Writes the catalog page the API returns, for a manual check.
 * node scripts/catalog-review-export.cjs tests/fixtures/catalog/fasig-2023-1023-155.txt catalog-review
 * Does not write to the database.
 */
const { readFileSync, mkdirSync, writeFileSync } = require("node:fs");
const path = require("node:path");
const { buildOwnCatalog, applyBlackType, reviewHtml } = require("../dist/lib/auction/catalogBuild");

const file = process.argv[2];
const out = process.argv[3] || path.join(process.cwd(), "catalog-review");
if (!file) {
  console.error("Pass a catalog text or leave it unset to use the Fasig fixture.");
  process.exit(1);
}
const text = readFileSync(file, "utf8");
const built = applyBlackType(buildOwnCatalog(text, {
  name: "Review",
  sourceUrl: "https://example.com/review",
  fetchedAt: "2026-12-16T00:00:00.000Z",
  sale: {
    sale: "Review sale",
    hip: "1",
    date: "2026-12-16",
    price: "",
    buyer: "",
    consignor: "",
    inFoalTo: "",
    sourceUrl: "https://example.com/review",
    fetchedAt: "2026-12-16T00:00:00.000Z",
  },
}), null);
mkdirSync(out, { recursive: true });
const html = reviewHtml(built);
writeFileSync(path.join(out, "page.html"), html);
console.log(JSON.stringify({ status: built.status, note: built.note, out: path.join(out, "page.html"), chars: html.length }));
