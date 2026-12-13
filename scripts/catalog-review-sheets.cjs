/**
 * Render the catalog sheet the page builder returns, beside the source PDF page.
 * node scripts/catalog-review-sheets.cjs
 * Writes /opt/cursor/artifacts/catalog-review-01.png ... and a flags json on stdout.
 */
const { execFileSync } = require("node:child_process");
const { readFileSync, writeFileSync, mkdirSync } = require("node:fs");
const { catalogParagraphsFromPdf } = require("../dist/lib/auction/pdfEmphasis");
const { buildShift, catalogDate, damIdentity, isBlocked } = require("../dist/lib/auction/catalogFamily");
const { catalogSheet } = require("../dist/lib/auction/catalogSheet");

const books = [
  {
    pdf: "/tmp/qh-books/2025QHYCatalog.pdf",
    url: "https://heritageplace.com/sales_2025/QHY/2025QHYCatalog.pdf",
    sale: "2025 Heritage Place Quarter Horse Yearling Sale",
    take: 25,
    prefer: (page) => /Daybrake/.test(page) && /Perfect Practice/.test(page) && /1st dam/i.test(page),
  },
  {
    pdf: "/tmp/qh-books/RUI25SEL-Complete_WEB_.pdf",
    url: "https://catalogs.robinglenn.com/Support/2585/SalePDF/RUI25SEL-Complete_WEB_.pdf",
    sale: "Ruidoso Select 2025",
    take: 5,
  },
];

function pageText(pdf) {
  return execFileSync("pdftotext", ["-layout", pdf, "-"], { maxBuffer: 80_000_000 }).toString("utf8").split("\f");
}

function extract(pdf, pageNo, dest) {
  execFileSync("python3", ["-c", `
from pypdf import PdfReader, PdfWriter
r = PdfReader(${JSON.stringify(pdf)})
w = PdfWriter()
w.add_page(r.pages[${pageNo - 1}])
w.write(${JSON.stringify(dest)})
`]);
}

const jobs = [];
for (const book of books) {
  const pages = pageText(book.pdf);
  const chosen = [];
  pages.forEach((text, index) => {
    if (book.prefer && book.prefer(text)) chosen.unshift({ n: index + 1, text });
  });
  pages.forEach((text, index) => {
    if (chosen.length >= book.take) return;
    if (!/\b1st dam\b/i.test(text) || !/\b2nd dam\b/i.test(text)) return;
    if (chosen.some((item) => item.n === index + 1)) return;
    chosen.push({ n: index + 1, text });
  });
  for (const item of chosen.slice(0, book.take)) {
    jobs.push({ ...book, ...item });
  }
}

mkdirSync("/tmp/review-pages", { recursive: true });
const sheets = [];
jobs.forEach((job, index) => {
  const id = String(index + 1).padStart(2, "0");
  const one = `/tmp/review-pages/${id}.pdf`;
  const src = `/tmp/review-pages/${id}-src`;
  extract(job.pdf, job.n, one);
  execFileSync("pdftoppm", ["-png", "-r", "90", "-singlefile", one, src]);
  const body = readFileSync(one);
  const parsed = catalogParagraphsFromPdf(body);
  const dam = damIdentity(job.text);
  const built = buildShift(
    [{
      sale: job.sale,
      hip: "1",
      url: job.url,
      sha256: "a".repeat(64),
      date: catalogDate(job.text) || "2025-08",
      text: job.text,
      emphasisKnown: true,
    }],
    {
      name: (dam?.name || "Unknown").replace(/\s+SI\s*\d{2,3}\b/i, "").trim(),
      sex: "mare",
      year: dam?.year ?? null,
      sire: (dam?.by || "").replace(/\s+SI\s*\d{2,3}\b/i, "").trim(),
      dam: (dam?.secondDam || "").replace(/\s+SI\s*\d{2,3}\b/i, "").trim(),
    },
    [],
  );
  if (isBlocked(built)) {
    sheets.push({ id, src: src + ".png", blocked: built.reason, sale: job.sale, page: job.n });
    return;
  }
  const sheet = catalogSheet(built, parsed?.paragraphs ?? null, job.url);
  sheets.push({
    id,
    src: src + ".png",
    sale: job.sale,
    page: job.n,
    subject: built.header.name,
    emphasisKnown: sheet.emphasisKnown,
    officialUrl: job.url,
    blocks: sheet.blocks,
  });
  console.error(JSON.stringify({ id, subject: built.header.name, emphasisKnown: sheet.emphasisKnown, page: job.n }));
});

writeFileSync("/tmp/review-sheets.json", JSON.stringify(sheets));
execFileSync("python3", ["scripts/draw-catalog-sheets.py", "/tmp/review-sheets.json", "/opt/cursor/artifacts"], { stdio: "inherit" });
