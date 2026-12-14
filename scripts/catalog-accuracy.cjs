// Diff parsed catalog text against pdftotext. Does not write to the database.
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { writeFile, mkdtemp } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { catalogFetch } = require("../dist/lib/auction/http");
const { prepareCatalogPdf } = require("../dist/lib/auction/catalogOpen");
const { headerFromPdfText, textMatchPercent } = require("../dist/lib/auction/catalogAccuracy");
const { extractPdfText } = require("../dist/lib/auction/pdfText");

const exec = promisify(execFile);

function urls(pattern, hips) {
  return hips.map((hip) => pattern.replace("{hip}", String(hip)));
}

const samples = {
  fasig: [
    ...urls("https://www.fasigtipton.com/catalogs/2025/1020/{hip}.pdf", [1, 40, 80, 120, 160, 220, 300]),
    ...urls("https://www.fasigtipton.com/catalogs/2025/1103/{hip}.pdf", [1, 25, 54, 90, 140, 180, 220]),
    ...urls("https://www.fasigtipton.com/catalogs/2025/0804/{hip}.pdf", [1, 20, 50, 90, 130, 170]),
  ],
  keeneland: urls("https://secure.keeneland.com/sales/k225/pdfs/{hip}.pdf", [1, 50, 100, 200, 400, 802]),
  obs: urls("https://obscatalog.com/2025/142/{hip}.pdf", [1, 2, 4, 8, 16, 40]),
};

async function pdftotext(body) {
  const dir = await mkdtemp(path.join(tmpdir(), "catalog-qa-"));
  const file = path.join(dir, "page.pdf");
  await writeFile(file, body);
  try {
    const { stdout } = await exec("pdftotext", ["-layout", file, "-"], { maxBuffer: 2_000_000 });
    return stdout;
  } catch {
    return "";
  }
}

async function one(house, url) {
  const file = await catalogFetch(url);
  if (file.status !== 200 || file.body.subarray(0, 4).toString("latin1") !== "%PDF") return { url, rejected: true, reason: "no pdf", match: 0, known: false };
  const layer = await extractPdfText(file.body);
  const plain = (await pdftotext(file.body)) || layer;
  const header = headerFromPdfText(layer);
  const prepared = await prepareCatalogPdf(file.body, header, house, url);
  if (!prepared.ok) return { url, rejected: true, match: 0, known: false, warnings: prepared.warnings.slice(0, 3) };
  const match = textMatchPercent(prepared.page, plain);
  return { url, rejected: false, match, known: prepared.emphasisKnown, warnings: [] };
}

async function main() {
  for (const [house, list] of Object.entries(samples)) {
    const rows = [];
    for (const url of list) rows.push(await one(house, url));
    const passed = rows.filter((row) => !row.rejected);
    const match = passed.length ? Math.round((passed.reduce((sum, row) => sum + row.match, 0) / passed.length) * 10) / 10 : null;
    const known = rows.filter((row) => row.known).length;
    console.log(JSON.stringify({
      house,
      attempted: rows.length,
      passed: passed.length,
      rejectRate: rows.length ? Math.round(((rows.length - passed.length) / rows.length) * 1000) / 1000 : 0,
      textMatchPercent: match,
      emphasisKnown: known,
      rows,
    }));
  }
}

main();
