// Twenty parsed hips, checked against their own catalog text. Does not write to a database.
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const fs = require("node:fs");
const path = require("node:path");
const { hipsFromQhBook } = require("../dist/lib/auction/qhParse");
const { buildQhOwn, pageMatchesSource } = require("../dist/lib/auction/qhPage");

const exec = promisify(execFile);
const dir = process.env.QH_CATALOG_DIR || "/tmp/qh";
const fetchedAt = "2026-12-14T01:10:00.000Z";

const FILES = [
  ["heritage-s1.pdf", { house: "heritage", saleCode: "2024-qhy-1", saleName: "Heritage Place Quarter Horse Yearling Sale", saleYear: 2024, saleDate: "2024-09-19", sourceUrl: "https://heritageplace.com/sales_2024/QHY/SessionOne-Hips1-304.pdf" }],
  ["heritage-s2.pdf", { house: "heritage", saleCode: "2024-qhy-2", saleName: "Heritage Place Quarter Horse Yearling Sale", saleYear: 2024, saleDate: "2024-09-20", sourceUrl: "https://heritageplace.com/sales_2024/QHY/SessionTwo-Hips305-608-090624.pdf" }],
  ["heritage-s3.pdf", { house: "heritage", saleCode: "2024-qhy-3", saleName: "Heritage Place Quarter Horse Yearling Sale", saleYear: 2024, saleDate: "2024-09-21", sourceUrl: "https://heritageplace.com/sales_2024/QHY/SessionThree-Hips609-911.pdf" }],
  ["losal-2026.pdf", { house: "losalamitos", saleCode: "2026", saleName: "Los Alamitos Equine Sale", saleYear: 2026, saleDate: "2026-10-03", sourceUrl: "https://www.losalamitosequinesale.com/pdfs/2026/catalog.pdf" }],
  ["ruidoso-2026.pdf", { house: "ruidoso", saleCode: "2026-select", saleName: "Ruidoso Select Yearling Sale", saleYear: 2026, saleDate: "2026-09-04", sourceUrl: "https://catalogs.robinglenn.com/Support/3010/SalePDF/RUI26SEL_web.pdf" }],
  ["nm-2026.pdf", { house: "nmhb", saleCode: "2026-nm", saleName: "Ruidoso New Mexico Bred Quarter Horse Yearling Sale", saleYear: 2026, saleDate: "2026-08-15", sourceUrl: "https://catalogs.robinglenn.com/Support/2978/SalePDF/Rui26NM_Web.pdf", minHip: 81 }],
];

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let next = state;
    next = Math.imul(next ^ (next >>> 15), next | 1);
    next ^= next + Math.imul(next ^ (next >>> 7), next | 61);
    return ((next ^ (next >>> 14)) >>> 0) / 4294967296;
  };
}

async function textOf(file) {
  const { stdout } = await exec("pdftotext", ["-layout", file, "-"], { maxBuffer: 80_000_000 });
  return stdout;
}

async function main() {
  const entries = [];
  for (const [file, meta] of FILES) {
    const full = path.join(dir, file);
    if (!fs.existsSync(full)) {
      console.log(`SKIP ${file} missing`);
      continue;
    }
    const text = await textOf(full);
    const hips = hipsFromQhBook(text, { ...meta, fetchedAt });
    console.log(`${meta.house} ${file} hips ${hips.length}`);
    entries.push(...hips);
  }
  const rand = mulberry32(20261214);
  const pool = entries.filter((entry) => entry.text.includes("1st dam"));
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  const sample = pool.slice(0, 20);
  let failed = 0;
  for (const entry of sample) {
    const page = buildQhOwn(entry, null);
    const reason = pageMatchesSource(page, entry.text);
    const status = reason ? "FAIL" : "PASS";
    if (reason) failed += 1;
    console.log(`${status}\t${entry.house}\thip ${entry.hip}\t${entry.name}\t${reason}`);
  }
  console.log(JSON.stringify({ checked: sample.length, failed }));
  if (failed) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
