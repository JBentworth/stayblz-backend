// Diff parsed catalog text against pdftotext for a few public hips. Does not write to the database.
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { writeFile, mkdtemp } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { catalogFetch } = require("../dist/lib/auction/http");
const { extractPdfText } = require("../dist/lib/auction/pdfText");
const { parseCatalogPage } = require("../dist/lib/auction/catalogPage");
const { withPdfEmphasis } = require("../dist/lib/auction/pdfEmphasis");
const { accuracyGate, headerFromPdfText, textMatchPercent } = require("../dist/lib/auction/catalogAccuracy");

const exec = promisify(execFile);
const samples = {
  fasig: [155, 1, 2, 5, 6].map((hip, index) =>
    index === 0
      ? "https://www.fasigtipton.com/catalogs/2023/1023/155.pdf"
      : `https://www.fasigtipton.com/catalogs/2026/1012/${hip}.pdf`,
  ),
  keeneland: ["https://secure.keeneland.com/sales/k223/pdfs/802.pdf"],
  obs: ["https://obscatalog.com/2026/147/83.pdf"],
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
  if (file.status !== 200 || file.body.subarray(0, 4).toString("latin1") !== "%PDF") return { url, rejected: true, reason: "no pdf" };
  const layer = await extractPdfText(file.body);
  const plain = (await pdftotext(file.body)) || layer;
  const page = parseCatalogPage(layer, house, url);
  if (!page) return { url, rejected: true, reason: "unparsed", match: 0 };
  withPdfEmphasis(page, file.body);
  const header = headerFromPdfText(layer);
  const gate = accuracyGate(page, layer, { hip: header.hip, sire: header.sire, dam: header.dam, sex: header.sex, foalingYear: header.foalingYear });
  const match = textMatchPercent(page, plain);
  return { url, rejected: !gate.ok, match, warnings: gate.ok ? [] : gate.warnings.slice(0, 3) };
}

async function main() {
  for (const [house, urls] of Object.entries(samples)) {
    const rows = [];
    for (const url of urls) rows.push(await one(house, url));
    const passed = rows.filter((row) => !row.rejected);
    const match = passed.length ? Math.round((passed.reduce((sum, row) => sum + row.match, 0) / passed.length) * 10) / 10 : null;
    console.log(JSON.stringify({ house, attempted: rows.length, passed: passed.length, rejectRate: rows.length ? (rows.length - passed.length) / rows.length : 0, textMatchPercent: match, rows }));
  }
}

main();
