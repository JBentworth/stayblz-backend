// Dry-run the public hip lists for three recent sales per house. Does not write to the database.
// node scripts/catalog-hip-index.cjs
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { writeFile, mkdtemp } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { catalogFetch } = require("../dist/lib/auction/http");
const { hipsFromTable, hipsFromCatalogText, hipsFromKeenelandIndex } = require("../dist/lib/auction/hipCrawl");

const exec = promisify(execFile);

async function textOf(body) {
  const dir = await mkdtemp(path.join(tmpdir(), "catalog-index-"));
  const file = path.join(dir, "book.pdf");
  await writeFile(file, body);
  const { stdout } = await exec("pdftotext", ["-layout", file, "-"], { maxBuffer: 40_000_000 });
  return stdout;
}

async function pdf(url) {
  const file = await catalogFetch(url);
  if (file.status !== 200 || file.body.subarray(0, 4).toString("latin1") !== "%PDF") return "";
  return textOf(file.body);
}

async function fasigSale(year, mmdd, name) {
  const url = `https://www.fasigtipton.com/catalogs/${year}/${mmdd}/web.pdf`;
  const text = await pdf(url);
  const hips = hipsFromCatalogText(text, {
    house: "fasig",
    saleCode: mmdd,
    saleName: name,
    saleDate: null,
    sourceUrl: url,
    catalogFor: (hip) => `https://www.fasigtipton.com/catalogs/${year}/${mmdd}/${hip}.pdf`,
  });
  return { house: "fasig", sale: name, saleCode: mmdd, hips: hips.length, sample: hips.slice(0, 2).map((hip) => `${hip.hip} ${hip.sire} x ${hip.dam}`) };
}

async function keenelandSale(code, name) {
  let hips = 0;
  const sample = [];
  let books = 0;
  for (let book = 1; book <= 12; book++) {
    const url = `https://secure.keeneland.com/sales/${code}/pdfs/Book${book}.pdf`;
    const file = await catalogFetch(url);
    if (file.status !== 200 || file.body.subarray(0, 4).toString("latin1") !== "%PDF") break;
    books++;
    const text = await textOf(file.body);
    const rows = hipsFromKeenelandIndex(text, {
      house: "keeneland",
      saleCode: code,
      saleName: name,
      saleDate: null,
      sourceUrl: url,
      catalogFor: (hip) => `https://secure.keeneland.com/sales/${code}/pdfs/${hip}.pdf`,
    });
    hips += rows.length;
    if (sample.length < 2) sample.push(...rows.slice(0, 2 - sample.length).map((hip) => `${hip.hip} ${hip.sire} x ${hip.dam}`));
  }
  return { house: "keeneland", sale: name, saleCode: code, books, hips, sample };
}

async function obsSale(path, saleCode, name, catalogYear, catalogId) {
  const url = `https://obscatalog.com/${path}`;
  const file = await catalogFetch(url);
  const hips = hipsFromTable(file.body.toString("utf8"), {
    house: "obs",
    saleCode,
    saleName: name,
    saleDate: null,
    sourceUrl: url,
    catalogFor: (hip) => `https://obscatalog.com/${catalogYear}/${catalogId}/${hip}.pdf`,
  });
  return { house: "obs", sale: name, saleCode, hips: hips.length, sample: hips.slice(0, 2).map((hip) => `${hip.hip} ${hip.sire} x ${hip.dam} ${hip.sex} ${hip.foalingYear ?? ""}`) };
}

async function main() {
  const rows = [];
  rows.push(await fasigSale(2025, "1020", "Kentucky October Yearlings"));
  rows.push(await fasigSale(2025, "1103", "The November Sale"));
  rows.push(await fasigSale(2025, "0804", "The Saratoga Sale"));
  rows.push(await keenelandSale("k225", "2025 September Yearling"));
  rows.push(await keenelandSale("k224", "2024 September Yearling"));
  rows.push(await keenelandSale("k223", "2023 September Yearling"));
  rows.push(await obsSale("octoverlay/2025/", "2025-oct", "2025 October Yearling", 2025, "146"));
  rows.push(await obsSale("maroverlay/2025/", "2025-mar", "2025 March Two-Year-Olds", 2025, "142"));
  rows.push(await obsSale("aproverlay/2025/", "2025-apr", "2025 Spring Two-Year-Olds", 2025, "143"));
  for (const row of rows) console.log(JSON.stringify(row));
}

main();
