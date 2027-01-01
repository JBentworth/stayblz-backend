// On-demand catalog lookup, the accuracy gate, and a card that is captured only after the page is real.
const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FEATURE_AUCTION_ARCHIVE = "on";
process.env.FEATURE_CATALOG_LOOKUP = "on";
process.env.AUCTION_FETCH_GAP_MS = "0";

const { installDatabase } = require("./support/pgrest.cjs");
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { rankHipMatches } = require("../dist/lib/auction/hipMatch");
const { catalogParentScore } = require("../dist/lib/auction/catalogLookup");
const { cardFeeCents, catalogChargeCents, useCatalogStripe, resetCatalogSlots, takeCatalogSlot } = require("../dist/lib/auction/catalogPay");
const { accuracyGate, headerFromPdfText, foalingYearOf } = require("../dist/lib/auction/catalogAccuracy");
const { parseCatalogPage } = require("../dist/lib/auction/catalogPage");
const { withPdfEmphasis } = require("../dist/lib/auction/pdfEmphasis");
const { extractPdfText } = require("../dist/lib/auction/pdfText");
const { useAuctionHttp } = require("../dist/lib/auction/http");
const { hipsFromTable, fasigSaleMeta, hipsFromCatalogText, hipsFromKeenelandIndex } = require("../dist/lib/auction/hipCrawl");

const pdf = fs.readFileSync("tests/fixtures/catalog/fasig-2023-1023-155.pdf");
const member = "22222222-2222-4222-8222-222222222222";
let database, server, origin, token, hipIndexId;

function responseFor(url) {
  if (String(url).endsWith("/robots.txt")) {
    return { status: 200, url, headers: { get: () => "text/plain" }, arrayBuffer: async () => Buffer.from("User-agent: *\nAllow: /\n") };
  }
  if (String(url).endsWith("/155.pdf")) {
    return { status: 200, url, headers: { get: () => "application/pdf" }, arrayBuffer: async () => pdf };
  }
  return { status: 404, url, headers: { get: () => "text/plain" }, arrayBuffer: async () => Buffer.from("") };
}

before(async () => {
  database = await installDatabase(supabase);
  const db = database.db;
  await db.query("insert into auth.users(id, email) values ($1, $2)", [member, "owner@example.test"]);
  await db.query("update accounts set email='owner@example.test', first_name='Owen', last_name='Owner', status='active' where id=$1", [member]);
  token = auth.createSession({ id: member, username: "owner@example.test", displayName: "Owen Owner", role: "member", email: "owner@example.test" });
  await db.query(
    `insert into racing_horses (id, name, country, foaled_year, sex, sire, dam, breed)
     values ('33333333-3333-4333-8333-333333333333', 'Sota Summers', 'US', 2022, 'filly', 'Omaha Beach', 'Blenheim Palace', 'thoroughbred')`,
  );
  await db.query(
    `insert into owner_horses (owner_id, name, breed, sex, foaled_year, sire, dam, status)
     values ($1, 'Sota Summers', 'Thoroughbred', 'filly', 2022, 'Omaha Beach', 'Blenheim Palace', 'racing')`,
    [member],
  );
  hipIndexId = (
    await db.query(
      `insert into auction_hip_index (house, sale_code, sale_name, sale_date, hip, sire, dam, sire_key, dam_key, foaling_year, sex, catalog_url, source_url)
       values ('fasig', '1023', 'Kentucky October Yearlings', '2023-10-23', '155', 'Omaha Beach', 'Blenheim Palace', 'omaha beach', 'blenheim palace', 2022, 'filly',
               'https://www.fasigtipton.com/catalogs/2023/1023/155.pdf', 'https://www.fasigtipton.com/2023/Kentucky-October-Yearlings')
       returning id`,
    )
  ).rows[0].id;
  useAuctionHttp(async (url) => responseFor(url));
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  useAuctionHttp(null);
  useCatalogStripe(null);
  process.env.FEATURE_CATALOG_PAYWALL = "";
  if (server) await new Promise((resolve) => server.close(resolve));
  if (database) await database.close();
});

test("sire and dam match, and a different foal year is not this horse", () => {
  const hips = [
    { id: "a", sire: "Omaha Beach", dam: "Blenheim Palace", foalingYear: 2021, sex: "filly", hip: "1", saleName: "Later", saleDate: null, catalogUrl: "https://www.fasigtipton.com/a.pdf", house: "fasig" },
    { id: "b", sire: "OMAHA BEACH", dam: "Blenheim Palace", foalingYear: 2022, sex: "filly", hip: "155", saleName: "October", saleDate: "2023-10-23", catalogUrl: "https://www.fasigtipton.com/b.pdf", house: "fasig" },
    { id: "c", sire: "Other", dam: "Blenheim Palace", foalingYear: 2022, sex: "filly", hip: "9", saleName: "No", saleDate: null, catalogUrl: "https://www.fasigtipton.com/c.pdf", house: "fasig" },
  ];
  const ranked = rankHipMatches({ sire: "Omaha Beach", dam: "Blenheim Palace", year: 2022 }, hips);
  assert.deepEqual(ranked.map((hip) => hip.id), ["b"]);
  assert.equal(ranked[0].status, "suggested");
  assert.equal(ranked[0].yearMatch, true);
});

test("the fallback card fee is 3.9 percent plus 30 cents, so 15 dollars is 15.89", async () => {
  assert.equal(cardFeeCents(1500), 89);
  const { useCatalogCardRate } = require("../dist/lib/auction/catalogPay");
  useCatalogCardRate({ bps: 390, fixed: 30, cap: 0 });
  assert.deepEqual(await catalogChargeCents(1500), { amountCents: 1500, feeCents: 89, totalCents: 1589 });
  useCatalogCardRate(null);
});

test("a catalog host can be asked only once per gap", () => {
  resetCatalogSlots();
  assert.equal(takeCatalogSlot("www.fasigtipton.com", 10_000_000, 2000), true);
  assert.equal(takeCatalogSlot("www.fasigtipton.com", 10_001_000, 2000), false);
  assert.equal(takeCatalogSlot("www.keeneland.com", 10_001_000, 2000), true);
  resetCatalogSlots();
});

test("a year-only foaling line is the header year", () => {
  const text = "Dark Bay or Brown Filly;\nfoaled 2023\nBy IMPROBABLE (2016).\n1st dam\nALL IN TIME, by Curlin.\n";
  assert.equal(foalingYearOf("foaled 2023"), 2023);
  const header = headerFromPdfText(text);
  assert.equal(header.foalingYear, 2023);
  assert.equal(header.sire, "IMPROBABLE");
  assert.equal(header.dam, "ALL IN TIME");
  assert.equal(header.sex, "filly");
});

test("the accuracy gate accepts hip 155 and rejects a sire that is not on the page", async () => {
  const text = await extractPdfText(pdf);
  const page = parseCatalogPage(text, "fasig", "https://www.fasigtipton.com/catalogs/2023/1023/155.pdf");
  withPdfEmphasis(page, pdf);
  const index = { hip: "155", sire: "Omaha Beach", dam: "Blenheim Palace", sex: "filly", foalingYear: 2022 };
  const header = headerFromPdfText(text);
  assert.equal(header.hip, "155");
  assert.equal(header.foalingYear, 2022);
  const ok = accuracyGate(page, text, index);
  assert.equal(ok.ok, true, JSON.stringify(ok));
  const bad = accuracyGate(page, text, { ...index, sire: "Not The Sire" });
  assert.equal(bad.ok, false);
  const missing = accuracyGate({ ...page, dams: page.dams.filter((dam) => dam.generation !== 2) }, text, index);
  assert.equal(missing.ok, false);
});

test("a catalog book and a Keeneland index become hip rows", () => {
  const fasig = `Hip No.\nConsigned by Scott Mallory, Agent IV 1\nDark Bay or Brown Filly\nMay 14, 2024\nBy YAUPON (2017), black type winner.\n1st dam\nKADA, by Violence. 3 wins.\n2nd dam\nTAPIT TEN, by Tapit.\n`;
  const rows = hipsFromCatalogText(fasig, {
    house: "fasig",
    saleCode: "1020",
    saleName: "October",
    saleDate: "2025-10-20",
    sourceUrl: "https://www.fasigtipton.com/catalogs/2025/1020/web.pdf",
    catalogFor: (hip) => `https://www.fasigtipton.com/catalogs/2025/1020/${hip}.pdf`,
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].sire, "Yaupon");
  assert.equal(rows[0].dam, "Kada");
  assert.equal(rows[0].foalingYear, 2024);
  assert.equal(rows[0].sex, "filly");
  const keen = hipsFromKeenelandIndex(" 39 gr/ro. c.        Constitution          Memories Prevail        Creative Cause\n", {
    house: "keeneland",
    saleCode: "k225",
    saleName: "September",
    saleDate: null,
    sourceUrl: "https://secure.keeneland.com/sales/k225/pdfs/Book1.pdf",
    catalogFor: (hip) => `https://secure.keeneland.com/sales/k225/pdfs/${hip}.pdf`,
  });
  assert.equal(keen.length, 1);
  assert.equal(keen[0].sire, "Constitution");
  assert.equal(keen[0].dam, "Memories Prevail");
  assert.equal(keen[0].sex, "colt");
});

test("a public hip table becomes index rows", () => {
  const html = `<table><tr><th>Hip</th><th>Sire</th><th>Dam</th><th>Sex</th><th>Year</th><th>Consignor</th></tr>
    <tr><td>12</td><td>Omaha Beach</td><td>Blenheim Palace</td><td>Filly</td><td>2022</td><td>Indian Creek</td></tr></table>`;
  const rows = hipsFromTable(html, {
    house: "fasig",
    saleCode: "1023",
    saleName: "October",
    saleDate: "2023-10-23",
    sourceUrl: "https://www.fasigtipton.com/2023/Kentucky-October-Yearlings",
    catalogFor: (hip) => `https://www.fasigtipton.com/catalogs/2023/1023/${hip}.pdf`,
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].sireKey, "omaha beach");
  assert.equal(rows[0].sex, "filly");
  const meta = fasigSaleMeta('{"sale_identifier":"K24C","sale_name":"Kentucky October Yearlings","sale_start_date":"10-21-2024"}');
  assert.equal(meta.saleDate, "2024-10-21");
});

test("a parent name ignores case, punctuation, spacing, and a short partial", () => {
  assert.ok(catalogParentScore("AP Indy", "A.P. Indy") >= 0.98);
  assert.ok(catalogParentScore("gunrunner", "Gun Runner") >= 0.98);
  assert.ok(catalogParentScore("I'm A Dixie Girl", "Im A Dixie Girl") >= 0.98);
  assert.ok(catalogParentScore("Dixie Girl", "Im A Dixie Girl") >= 0.85);
  assert.ok(catalogParentScore("misch", "Into Mischief") >= 0.62);
  assert.ok(catalogParentScore("Tapit", "Tapiture") < 0.85);
  assert.ok(catalogParentScore("Perfect Practice", "Perfect Timber") < 0.62);
});

describe("catalog search over the hip index", { concurrency: false }, () => {
  test("sire and dam find the hip, and a mashed name does not hide it", async () => {
    await database.db.query(
      `insert into auction_hip_index (house, sale_code, sale_name, hip, sire, dam, sire_key, dam_key, foaling_year, catalog_url, source_url) values
       ('keeneland', 'k-gun', 'September Yearling', '12', 'Gun Runner', 'Design Mine', 'gun runner', 'design mine', 2020, 'https://secure.keeneland.com/sales/k225/pdfs/12.pdf', 'https://www.keeneland.com/sales'),
       ('fasig', 'nov', 'The November Sale', '205', 'A.P. Indy', 'Lacadena', 'ap indy', 'lacadena', 2006, 'https://www.fasigtipton.com/catalogs/2024/1103/205.pdf', 'https://www.fasigtipton.com/catalogs'),
       ('keeneland', 'k-tap', 'September Yearling', '40', 'Tapit', 'Take Charge Brandi', 'tapit', 'take charge brandi', 2018, 'https://secure.keeneland.com/sales/k225/pdfs/40.pdf', 'https://www.keeneland.com/sales'),
       ('keeneland', 'k-ture', 'September Yearling', '41', 'Tapiture', 'Hello Gypsy', 'tapiture', 'hello gypsy', 2019, 'https://secure.keeneland.com/sales/k225/pdfs/41.pdf', 'https://www.keeneland.com/sales'),
       ('obs', 'dixie', 'March', '77', 'Perfect Timber', 'Im A Dixie Girl', 'perfect timber', 'im a dixie girl', 2021, 'https://obscatalog.com/2021/77.pdf', 'https://obssales.com/catalogs'),
       ('obs', 'misch', 'March', '10', 'Into Mischief', 'Island Escape', 'into mischief', 'island escape', 2019, 'https://obscatalog.com/2021/10.pdf', 'https://obssales.com/catalogs'),
       ('keeneland', 'k223', 'September Yearling', '802', 'Omaha Beach', 'Blenheim Palace', 'omaha beach', 'blenheim palace', 2021, 'https://secure.keeneland.com/sales/k223/pdfs/802.pdf', 'https://www.keeneland.com/sales'),
       ('obs', 'charge', 'October', '15', 'Take Charge Indy', 'Ribbing', 'take charge indy', 'ribbing', 2020, 'https://obscatalog.com/2022/15.pdf', 'https://obssales.com/catalogs')`,
    );

    async function search(query) {
      const response = await fetch(origin + "/api/search/catalog?" + query);
      assert.equal(response.status, 200);
      return response.json();
    }

    const parents = await search("sire=" + encodeURIComponent("Omaha Beach") + "&dam=" + encodeURIComponent("Blenheim Palace") + "&name=" + encodeURIComponent("Sota Summers") + "&year=2022");
    assert.equal(parents.results[0].hip, "155");
    assert.equal(parents.results[0].sire, "Omaha Beach");
    assert.equal(parents.results[0].dam, "Blenheim Palace");
    assert.equal(parents.results[0].source, "index");
    assert.equal(parents.results[0].matchReason, "sire_dam");
    assert.equal(parents.results[0].foalingYear, 2022);
    assert.ok(parents.results.every((row) => row.sire === "Omaha Beach" && row.dam === "Blenheim Palace"));

    const mashed = await search("q=" + encodeURIComponent("Sota Summers Omaha Beach Blenheim Palace"));
    assert.ok(mashed.results.some((row) => row.hip === "155" && row.sire === "Omaha Beach"));

    const cross = await search("q=" + encodeURIComponent("Omaha Beach x Blenheim Palace"));
    assert.ok(cross.results.some((row) => row.hip === "155"));

    const spaced = await search("q=" + encodeURIComponent("gunrunner"));
    assert.equal(spaced.results[0].sire, "Gun Runner");

    const periods = await search("q=" + encodeURIComponent("AP Indy"));
    assert.equal(periods.results[0].sire, "A.P. Indy");
    assert.equal(periods.results.some((row) => row.sire === "Take Charge Indy"), false);

    const apostrophe = await search("q=" + encodeURIComponent("I'm A Dixie Girl"));
    assert.equal(apostrophe.results[0].dam, "Im A Dixie Girl");

    const partial = await search("q=" + encodeURIComponent("Dixie Girl"));
    assert.ok(partial.results.some((row) => row.dam === "Im A Dixie Girl"));

    const tapit = await search("q=" + encodeURIComponent("Tapit"));
    assert.equal(tapit.results[0].sire, "Tapit");
    assert.equal(tapit.results.some((row) => row.sire === "Tapiture"), false);

    const stem = await search("q=" + encodeURIComponent("misch"));
    assert.ok(stem.results.some((row) => row.sire === "Into Mischief"));

    const missing = await search("q=" + encodeURIComponent("Perfect Practice Golden Boi Jess Mas"));
    assert.deepEqual(missing.results, []);
  });
});

describe("catalog paywall", { concurrency: false }, () => {
  test("a failed gate cancels the authorization and does not capture", async () => {
    process.env.FEATURE_CATALOG_PAYWALL = "on";
    resetCatalogSlots();
    const calls = [];
    useCatalogStripe({
      authorize: async () => {
        calls.push("authorize");
        return { id: "pi_fail", clientSecret: "pi_fail_secret", status: "requires_payment_method" };
      },
      retrieve: async (id) => ({ id, clientSecret: `${id}_secret`, status: "requires_capture" }),
      capture: async () => {
        calls.push("capture");
      },
      cancel: async () => {
        calls.push("cancel");
      },
      refund: async () => {
        calls.push("refund");
      },
    });
    await database.db.query("update auction_hip_index set sire='Not The Sire', sire_key='not the sire' where id=$1", [hipIndexId]);
    const res = await fetch(origin + "/api/catalog-hips/" + hipIndexId + "/unlock", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ idempotencyKey: "fail-key-155" }),
    });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.state, "unavailable");
    assert.equal(body.charged, false);
    assert.equal(body.officialUrl.includes("155.pdf"), true);
    assert.deepEqual(calls, []);
    const purchases = await database.db.query("select status from catalog_page_purchases");
    assert.equal(purchases.rows.length, 0);
    await database.db.query("update auction_hip_index set sire='Omaha Beach', sire_key='omaha beach' where id=$1", [hipIndexId]);
    await database.db.query("delete from catalog_page_purchases");
  });

  test("a page that passes the gate is captured once", async () => {
    process.env.FEATURE_CATALOG_PAYWALL = "on";
    resetCatalogSlots();
    const calls = [];
    useCatalogStripe({
      authorize: async () => {
        calls.push("authorize");
        return { id: "pi_ok", clientSecret: "pi_ok_secret", status: "requires_payment_method" };
      },
      retrieve: async (id) => {
        calls.push("retrieve");
        return { id, clientSecret: `${id}_secret`, status: "requires_capture" };
      },
      capture: async () => {
        calls.push("capture");
      },
      cancel: async () => {
        calls.push("cancel");
      },
      refund: async () => {
        calls.push("refund");
      },
    });
    const started = await fetch(origin + "/api/catalog-hips/" + hipIndexId + "/unlock", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ idempotencyKey: "ok-key-155" }),
    });
    const quote = await started.json();
    assert.equal(started.status, 200, JSON.stringify(quote));
    assert.equal(quote.clientSecret, "pi_ok_secret");
    assert.equal(quote.priceCents, 1500);
    assert.equal(quote.cardFeeCents, 45);
    assert.equal(quote.totalCents, 1545);
    assert.deepEqual(calls, ["authorize"]);
    resetCatalogSlots();
    const res = await fetch(origin + "/api/catalog-hips/" + hipIndexId + "/settle", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({}),
    });
    const body = await res.json();
    assert.equal(body.state, "page", JSON.stringify(body.warnings ?? body));
    assert.equal(body.charged, true);
    assert.equal(body.page.hip, "155");
    assert.deepEqual(calls, ["authorize", "retrieve", "capture"]);
    const saved = await database.db.query("select source_sha256, parser_version from auction_catalog_pages");
    assert.equal(saved.rows.length, 1);
    assert.equal(saved.rows[0].parser_version, "catalog-2");
    assert.equal(saved.rows[0].source_sha256.length, 64);
    resetCatalogSlots();
    const preview = await fetch(origin + "/api/catalog-hips/" + hipIndexId + "/page");
    const shown = await preview.json();
    assert.equal(shown.state, "preview");
    assert.equal(shown.priceCents, 1500);
    assert.equal(shown.feeCents, 45);
    assert.equal(shown.totalCents, 1545);
  });

  test("a changed source PDF is gated again and a miss leaves the saved page", async () => {
    process.env.FEATURE_CATALOG_PAYWALL = "on";
    resetCatalogSlots();
    const before = await database.db.query("select source_sha256 from auction_catalog_pages");
    const saved = before.rows[0].source_sha256;
    useAuctionHttp(async (url) => {
      if (String(url).endsWith("/robots.txt")) return responseFor(url);
      return { status: 200, url, headers: { get: () => "application/pdf" }, arrayBuffer: async () => Buffer.from("%PDF-1.4\nnot a catalog page") };
    });
    const res = await fetch(origin + "/api/catalog-hips/" + hipIndexId + "/page", {
      headers: { Authorization: `Bearer ${token}` },
    });
    const body = await res.json();
    assert.equal(body.state, "unavailable");
    assert.equal(body.charged, false);
    const after = await database.db.query("select source_sha256 from auction_catalog_pages");
    assert.equal(after.rows[0].source_sha256, saved);
    useAuctionHttp(async (url) => responseFor(url));
  });

  test("a community horse id is the horse on catalog pages and sales history", async () => {
    const owner = (
      await database.db.query(
        `insert into owner_horses (owner_id, name, breed, sex, foaled_year, sire, dam, status, visibility)
         values ($1, 'Anonymity', 'Thoroughbred', 'mare', 2014, 'Tapit', 'Stormy Sunday', 'retired', 'members') returning id`,
        [member],
      )
    ).rows[0].id;
    const pages = await fetch(origin + "/api/horses/" + owner + "/catalog-pages");
    assert.equal(pages.status, 200);
    const pageBody = await pages.json();
    assert.equal(pageBody.horseId, owner);
    assert.deepEqual(pageBody.pages, []);
    const history = await fetch(origin + "/api/horses/" + owner + "/sales-history");
    assert.equal(history.status, 200);
    const historyBody = await history.json();
    assert.equal(historyBody.ownerHorseId, owner);
    assert.deepEqual(historyBody.sales, []);
    const hidden = (
      await database.db.query(
        `insert into owner_horses (owner_id, name, breed, sex, foaled_year, sire, dam, status, visibility)
         values ($1, 'Private Mare', 'Thoroughbred', 'mare', 2018, 'Tapit', 'Other', 'retired', 'private') returning id`,
        [member],
      )
    ).rows[0].id;
    assert.equal((await fetch(origin + "/api/horses/" + hidden + "/catalog-pages")).status, 404);
  });

  test("GET /api/catalog-hips/:id returns the hip and its source", async () => {
    const res = await fetch(origin + "/api/catalog-hips/" + hipIndexId);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.hip, "155");
    assert.equal(body.sire, "Omaha Beach");
    assert.equal(body.source.company, "Fasig-Tipton");
    assert.equal(body.source.sale, "Kentucky October Yearlings");
    assert.equal(body.source.hip, "155");
    assert.equal(body.source.officialCatalogUrl, "https://www.fasigtipton.com/catalogs/2023/1023/155.pdf");
    assert.equal(body.source.sourceDate, "2023-10-23");
  });

  test("with the paywall on, the hip record names the hip but gives away none of the page", async () => {
    process.env.FEATURE_CATALOG_PAYWALL = "on";
    try {
      const res = await fetch(origin + "/api/catalog-hips/" + hipIndexId);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.hip, "155");
      assert.equal(body.source.company, "Fasig-Tipton");
      assert.equal(body.sireParagraph, "");
      assert.deepEqual(body.dams, []);
      assert.deepEqual(body.sales, []);
      assert.equal(body.priceCents, 1500);
      assert.equal(body.cardFeeCents, 45);
      assert.equal(body.purchased, false);
    } finally {
      process.env.FEATURE_CATALOG_PAYWALL = "";
    }
  });

  test("unlock without an idempotency key still starts checkout, and a missing page is not charged", async () => {
    process.env.FEATURE_CATALOG_PAYWALL = "on";
    resetCatalogSlots();
    const calls = [];
    useCatalogStripe({
      authorize: async () => {
        calls.push("authorize");
        return { id: "pi_free", clientSecret: "pi_free_secret", status: "requires_payment_method" };
      },
      retrieve: async (id) => ({ id, clientSecret: `${id}_secret`, status: "requires_capture" }),
      capture: async () => {
        calls.push("capture");
      },
      cancel: async () => {
        calls.push("cancel");
      },
      refund: async () => {
        calls.push("refund");
      },
    });
    await database.db.query("delete from catalog_page_purchases");
    const started = await fetch(origin + "/api/catalog-hips/" + hipIndexId + "/unlock", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({}),
    });
    const quote = await started.json();
    assert.equal(started.status, 200, JSON.stringify(quote));
    assert.equal(typeof quote.clientSecret, "string");
    assert.equal(quote.priceCents, 1500);
    await database.db.query("update auction_hip_index set sire='Not The Sire', sire_key='not the sire' where id=$1", [hipIndexId]);
    resetCatalogSlots();
    const settled = await fetch(origin + "/api/catalog-hips/" + hipIndexId + "/settle", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({}),
    });
    const body = await settled.json();
    assert.equal(body.state, "unavailable");
    assert.equal(body.charged, false);
    assert.equal(calls.includes("capture"), false);
    assert.equal(calls.includes("cancel"), true);
    await database.db.query("update auction_hip_index set sire='Omaha Beach', sire_key='omaha beach' where id=$1", [hipIndexId]);
    await database.db.query("delete from catalog_page_purchases");
    process.env.FEATURE_CATALOG_PAYWALL = "";
  });

  test("with the paywall off, a catalog page opens free and unlock does not call Stripe", async () => {
    process.env.FEATURE_CATALOG_PAYWALL = "";
    resetCatalogSlots();
    const calls = [];
    useCatalogStripe({
      authorize: async () => {
        calls.push("authorize");
        return { id: "pi_off", clientSecret: "pi_off_secret", status: "requires_payment_method" };
      },
      retrieve: async (id) => ({ id, clientSecret: `${id}_secret`, status: "requires_capture" }),
      capture: async () => {
        calls.push("capture");
      },
      cancel: async () => {
        calls.push("cancel");
      },
      refund: async () => {
        calls.push("refund");
      },
    });
    const page = await fetch(origin + "/api/catalog-hips/" + hipIndexId + "/page");
    const shown = await page.json();
    assert.equal(shown.state, "page");
    assert.equal(shown.charged, false);
    const unlock = await fetch(origin + "/api/catalog-hips/" + hipIndexId + "/unlock", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({}),
    });
    const opened = await unlock.json();
    assert.equal(unlock.status, 200, JSON.stringify(opened));
    assert.equal(opened.state, "page");
    assert.equal(opened.charged, false);
    assert.deepEqual(calls, []);
    const features = await fetch(origin + "/api/features");
    const flags = await features.json();
    assert.equal(flags.catalogPaywall, false);
    useCatalogStripe(null);
  });

  test("the lookup flag hides the new route", async () => {
    process.env.FEATURE_CATALOG_LOOKUP = "off";
    const hidden = await fetch(origin + "/api/catalog-hips/" + hipIndexId + "/page");
    assert.equal(hidden.status, 404);
    process.env.FEATURE_CATALOG_LOOKUP = "on";
    process.env.FEATURE_CATALOG_PAYWALL = "";
  });
});
