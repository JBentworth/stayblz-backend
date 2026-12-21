const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";

const { PDFDocument } = require("pdf-lib");
const { installDatabase } = require("./support/pgrest.cjs");
const { app } = require("../dist/app");
const pages = require("../dist/lib/auction/catalogPagePdf");

let server;
let origin;
let db;

before(async () => {
  db = (await installDatabase(require("../dist/lib/supabase").supabase)).db;
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});
after(() => new Promise((resolve) => server.close(resolve)));

test("catalog page numbers follow Keeneland, Heritage Place, and Magic Millions", () => {
  assert.equal(pages.catalogPageNumber({ hip: "12", url: "https://secure.keeneland.com/sales/K427/pdfs/12.pdf" }), 1);
  assert.equal(pages.catalogPageNumber({ hip: "1", url: "https://heritageplace.com/sales_2027/WMX/SessionOne.pdf" }), 3);
  assert.equal(pages.catalogPageNumber({ hip: "355", url: "https://heritageplace.com/sales_2027/WMX/SessionOne.pdf" }), 357);
  assert.equal(pages.catalogPageNumber({ hip: "356", url: "https://heritageplace.com/sales_2027/WMX/SessionTwo.pdf" }), 3);
  assert.equal(pages.catalogPageNumber({ hip: "711", url: "https://heritageplace.com/sales_2027/WMX/SessionTwo.pdf" }), 358);
  assert.equal(pages.catalogPageNumber({ hip: "712", url: "https://heritageplace.com/sales_2027/WMX/SessionThree.pdf" }), 3);
  assert.equal(pages.catalogPageNumber({ hip: "1063", url: "https://heritageplace.com/sales_2027/WMX/SessionThree.pdf" }), 354);
  assert.equal(pages.catalogPageNumber({ hip: "1", url: "https://www.magicmillions.com.au/wp-content/uploads/2026/06/27GPR_CataloguePDF.pdf" }), 2);
  assert.equal(pages.catalogPageNumber({ hip: "40", url: "https://example.test/book.pdf#page=9" }), 9);
  assert.equal(pages.catalogPageNumber({ hip: "40", url: "https://example.test/book.pdf", storedPage: 7 }), 7);
  assert.equal(pages.catalogPageNumber({ hip: "1", url: "https://heritageplace.com/sales_2027/WMX/SessionOne.pdf" }, 2), 2);
});

test("catalog PDF hosts are limited to known auction houses and Supabase storage", () => {
  assert.equal(pages.catalogPdfUrlAllowed("https://secure.keeneland.com/sales/K427/pdfs/1.pdf"), true);
  assert.equal(pages.catalogPdfUrlAllowed("https://heritageplace.com/sales_2027/WMX/SessionOne.pdf"), true);
  assert.equal(pages.catalogPdfUrlAllowed("https://www.magicmillions.com.au/wp-content/uploads/2026/06/27GPR_CataloguePDF.pdf"), true);
  assert.equal(pages.catalogPdfUrlAllowed("https://xyz.supabase.co/storage/v1/object/auction-catalogs/a.pdf"), true);
  assert.equal(pages.catalogPdfUrlAllowed("https://evil.example/catalog.pdf"), false);
  assert.equal(pages.catalogPdfUrlAllowed("http://heritageplace.com/sales_2027/WMX/SessionOne.pdf"), false);
  assert.equal(pages.catalogPdfUrlAllowed("https://127.0.0.1/catalog.pdf"), false);
  assert.equal(pages.catalogPdfUrlAllowed("https://heritageplace.com.evil.test/catalog.pdf"), false);
});

test("pdf-lib extracts one page from a multi-page catalog", async () => {
  const source = await PDFDocument.create();
  source.addPage([200, 200]);
  source.addPage([220, 220]);
  const extracted = await pages.extractCatalogPage(Buffer.from(await source.save()), 2);
  const opened = await PDFDocument.load(extracted.bytes);
  assert.equal(opened.getPageCount(), 1);
  assert.equal(extracted.pageNumber, 2);
  assert.equal(Math.round(opened.getPage(0).getWidth()), 220);
});

test("a hip with no catalog PDF answers 404", async () => {
  const house = await db.query("insert into auction_houses (name, slug, breed) values ('Test House', 'test-house-pdf', 'TB') returning id");
  const sale = await db.query(
    "insert into auction_sales (house_id, breed, sale_code, name, year, source) values ($1, 'TB', 'pdf', 'PDF Sale', 2027, 'test') returning id",
    [house.rows[0].id],
  );
  const hip = await db.query(
    "insert into auction_hips (sale_id, breed, hip, hip_num, horse_name) values ($1, 'TB', '9', 9, 'No Page') returning id",
    [sale.rows[0].id],
  );
  const missing = await fetch(origin + "/api/auction/hips/" + hip.rows[0].id + "/catalog-page.pdf");
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: "Catalog page not on file for this hip." });
});

test("the download folder is trimmed to its limits, oldest first", async () => {
  const fs = require("node:fs/promises");
  const os = require("node:os");
  const path = require("node:path");
  const { trimCache } = require("../dist/lib/auction/catalogPagePdf");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "stayblz-trim-"));
  try {
    for (let i = 0; i < 5; i += 1) {
      const file = path.join(dir, `f${i}`);
      await fs.writeFile(file, Buffer.alloc(100));
      await fs.utimes(file, 1_000 + i, 1_000 + i);
    }
    await trimCache(dir, 4, 10_000);
    assert.deepEqual((await fs.readdir(dir)).sort(), ["f1", "f2", "f3", "f4"]);
    await trimCache(dir, 4, 250);
    assert.deepEqual((await fs.readdir(dir)).sort(), ["f3", "f4"]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
