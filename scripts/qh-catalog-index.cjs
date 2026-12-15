// Count hips in the public Quarter Horse books. Does not write to a database unless --yes is given.
// Uses files already in QH_CATALOG_DIR when they are present, and does not fetch Equibase.
//
//   QH_CATALOG_DIR=<folder with the books> node scripts/qh-catalog-index.cjs          count only
//   QH_CATALOG_DIR=<folder with the books> node scripts/qh-catalog-index.cjs --yes    save to the .env database
//
// A sale is saved only when every one of its books is in the folder. Saving again updates the same rows.
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const fs = require("node:fs");
const path = require("node:path");
const write = process.argv.includes("--yes");
if (write) {
  require("../dist/lib/loadEnv");
  // Saving is refused unless both switches are on. They are on in production; this is the same for this run only.
  process.env.FEATURE_QH_CATALOGS = "on";
  process.env.CATALOG_RESOLVE_ONLINE = "on";
}
const { QH_BOOKS, QH_NOT_FETCHED, booksFromText, saveQhEntries } = require("../dist/lib/auction/qhIndex");
const { hipsFromQhBook } = require("../dist/lib/auction/qhParse");

const exec = promisify(execFile);
const dir = process.env.QH_CATALOG_DIR || "/tmp/qh";
const fetchedAt = new Date().toISOString();

const LOCAL = {
  "https://heritageplace.com/sales_2024/QHY/SessionOne-Hips1-304.pdf": "heritage-s1.pdf",
  "https://heritageplace.com/sales_2024/QHY/SessionTwo-Hips305-608-090624.pdf": "heritage-s2.pdf",
  "https://heritageplace.com/sales_2024/QHY/SessionThree-Hips609-911.pdf": "heritage-s3.pdf",
  "https://heritageplace.com/wp-content/uploads/2024/04/2024-HP-QHY-1-911.pdf": "heritage-results.pdf",
  "https://catalogs.robinglenn.com/Support/3010/SalePDF/RUI26SEL_web.pdf": "ruidoso-2026.pdf",
  "https://catalogs.robinglenn.com/Support/2978/SalePDF/Rui26NM_Web.pdf": "nm-2026.pdf",
  "https://www.losalamitosequinesale.com/pdfs/2026/catalog.pdf": "losal-2026.pdf",
};

async function textOf(file) {
  const { stdout } = await exec("pdftotext", ["-layout", file, "-"], { maxBuffer: 80_000_000 });
  return stdout;
}

async function main() {
  const report = [];
  for (const book of QH_BOOKS) {
    const texts = [];
    for (const url of book.urls) {
      const local = LOCAL[url] ? path.join(dir, LOCAL[url]) : "";
      if (!local || !fs.existsSync(local)) {
        report.push({ house: book.house, sale: book.saleName, url, hips: 0, skipped: "file not in " + dir });
        continue;
      }
      const text = await textOf(local);
      const hips = hipsFromQhBook(text, { ...book, sourceUrl: url, fetchedAt });
      texts.push({ url, text, hips: hips.length });
      report.push({ house: book.house, sale: book.saleName, url, hips: hips.length });
    }
    const parsed = booksFromText(book, texts, "", fetchedAt);
    console.log(JSON.stringify({ house: book.house, sale: book.saleName, year: book.saleYear, hips: parsed.entries.length, files: texts.map((file) => ({ url: file.url, hips: file.hips })) }));
    if (!write) continue;
    if (texts.length < book.urls.length) {
      console.log(`  not saved: ${book.urls.length - texts.length} of its books are missing`);
      continue;
    }
    let saved = 0;
    for (let i = 0; i < parsed.entries.length; i += 8)
      saved += (await Promise.all(parsed.entries.slice(i, i + 8).map((entry) => saveQhEntries([entry])))).reduce((sum, count) => sum + count, 0);
    console.log(`  saved ${saved} of ${parsed.entries.length}`);
  }
  console.log(JSON.stringify({ notFetched: QH_NOT_FETCHED }));
  if (report.some((row) => row.skipped)) console.log(JSON.stringify({ missing: report.filter((row) => row.skipped) }));
}

main().then(() => write && setTimeout(() => process.exit(0), 200), (error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
