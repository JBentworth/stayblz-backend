/**
 * Parse public Quarter Horse catalog books and print hip counts.
 * Does not write to the database. A 403 is recorded once and not retried.
 *
 * node scripts/catalog-qh-count.cjs [out.json]
 */
const { writeFileSync, mkdtempSync, existsSync, readFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { catalogFetch } = require("../dist/lib/auction/http");
const { hipsFromQuarterHorseBook, heritageCatalogLinks } = require("../dist/lib/auction/qhSales");

const salePages = [
  "https://heritageplace.com/services/46th-annual-quarter-horse-yearling-sale/",
  "https://heritageplace.com/services/47th-annual-quarter-horse-yearling-sale/",
  "https://heritageplace.com/services/48th-annual-quarter-horse-yearling-sale/",
  "https://heritageplace.com/services/47th-annual-fall-mixed-sale/",
  "https://heritageplace.com/services/48th-annual-fall-mixed-sale/",
  "https://heritageplace.com/services/49th-annual-fall-mixed-sale/",
  "https://heritageplace.com/services/47th-annual-winter-mixed-sale/",
  "https://heritageplace.com/services/48th-annual-winter-mixed-sale/",
  "https://heritageplace.com/services/49th-annual-winter-mixed-sale/",
  "https://www.raceruidoso.com/horse-sales",
];

const extraPdfs = [
  "https://heritageplace.com/sales_2025/QHY/2025QHYCatalog.pdf",
  "https://heritageplace.com/sales_2025/FMX/CatalogAll.pdf",
  "https://catalogs.robinglenn.com/Support/2585/SalePDF/RUI25SEL-Complete_WEB_.pdf",
];

function pdfLinks(html, pageUrl) {
  const origin = new URL(pageUrl).origin;
  const fromHeritage = heritageCatalogLinks(html, origin);
  const found = new Set(fromHeritage);
  for (const match of html.matchAll(/https?:\/\/[^"'\s>]+\.pdf/gi)) found.add(match[0]);
  for (const match of html.matchAll(/href="([^"]+\.pdf)"/gi)) {
    try {
      found.add(new URL(match[1], pageUrl).href);
    } catch {
      /* skip a bad link */
    }
  }
  return [...found].filter((url) => /catalog|sales_|SalePDF|WEB/i.test(url) && !/disclaimer|buyer|transfer|agent|repository|keystone/i.test(url));
}

async function main() {
  const books = new Map();
  for (const url of extraPdfs) books.set(url, { url, from: "known" });
  for (const page of salePages) {
    const file = await catalogFetch(page);
    if (file.status === 403) {
      console.log(JSON.stringify({ page, status: 403, pdfs: 0 }));
      continue;
    }
    const html = file.body.toString("utf8");
    const pdfs = pdfLinks(html, page);
    console.log(JSON.stringify({ page, status: file.status, pdfs: pdfs.length }));
    if (!pdfs.length) {
      const hints = [...html.matchAll(/href="([^"]+)"/gi)].map((match) => match[1]).filter((href) => /futur|catalog|sale|pdf/i.test(href));
      console.log(JSON.stringify({ page, hints: hints.slice(0, 15) }));
    }
    for (const pdf of pdfs) {
      if (/Session|Index|Consignor|SireIndex|DamIndex|HorseIndex|Disclaimer|Hip\d+\.pdf/i.test(pdf)) continue;
      if (!/Catalog|Complete_WEB|WEB_|CatalogAll/i.test(pdf)) continue;
      books.set(pdf, { url: pdf, from: page });
    }
  }
  const sales = [];
  for (const book of books.values()) {
    const local = book.url.endsWith("2025QHYCatalog.pdf") && existsSync("/tmp/2025QHYCatalog.pdf") ? "/tmp/2025QHYCatalog.pdf" : "";
    let file;
    try {
      file = local
        ? { status: 200, body: readFileSync(local), url: book.url }
        : await catalogFetch(book.url);
    } catch (error) {
      sales.push({ url: book.url, status: 0, hips: 0, error: error.message || "fetch failed" });
      console.log(JSON.stringify(sales.at(-1)));
      continue;
    }
    if (file.status === 403) {
      sales.push({ url: book.url, status: 403, hips: 0 });
      console.log(JSON.stringify(sales.at(-1)));
      continue;
    }
    if (file.status !== 200 || file.body.subarray(0, 4).toString() !== "%PDF") {
      sales.push({ url: book.url, status: file.status, hips: 0, bytes: file.body.length });
      console.log(JSON.stringify(sales.at(-1)));
      continue;
    }
    const kept = /2025QHY|CatalogAll|Complete_WEB|Futur/i.test(book.url);
    if (kept) {
      const { mkdirSync } = require("node:fs");
      mkdirSync("/tmp/qh-books", { recursive: true });
      writeFileSync(path.join("/tmp/qh-books", book.url.split("/").pop()), file.body);
    }
    const dir = mkdtempSync(path.join(tmpdir(), "qh-book-"));
    const pdfPath = path.join(dir, "book.pdf");
    writeFileSync(pdfPath, file.body);
    const text = execFileSync("pdftotext", ["-layout", pdfPath, "-"], { maxBuffer: 80_000_000 }).toString("utf8");
    const hips = hipsFromQuarterHorseBook(text);
    sales.push({ url: book.url, status: 200, bytes: file.body.length, hips: hips.length, sample: hips.slice(0, 2) });
    console.log(JSON.stringify({ url: book.url, status: 200, bytes: file.body.length, hips: hips.length }));
    book.hips = hips;
  }
  const out = process.argv[2] || "/tmp/qh-index.json";
  writeFileSync(out, JSON.stringify({ sales, books: [...books.values()].map((book) => ({ url: book.url, hips: book.hips || [] })) }));
  console.log("wrote", out);
}

main().catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});
