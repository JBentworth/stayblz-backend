const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const hipAnalysis = require("../dist/lib/stayblzAiHipAnalysis");
const { workflowFeature, normalizeWorkflowBody } = require("../dist/lib/stayblzAiWorkflows");

const jay = "c3333333-3333-4333-8333-333333333333";
const catalogText = fs.readFileSync("tests/fixtures/catalog/fasig-2020-1026-98.txt", "utf8");
const qhText = fs.readFileSync("tests/fixtures/catalog/qh-heritage-2024-609-gunsumoke.txt", "utf8");
const catalogPdf = fs.readFileSync("tests/fixtures/catalog/fasig-2020-1026-98.pdf");

describe("Stayblz AI hip analysis", { concurrency: 1 }, () => {
  let database, db, server, origin, admin;
  const originalFetch = global.fetch;
  const calls = [];
  let pdfFetches = 0;
  let scripted = {
    json: {
      summary: "Panther Island is the catalog yearling on file.",
      pedigreeRundown: "Hip 98 is a 2019 colt by Speightstown out of Holiday Blues.",
      raceRecord: "This hip is a yearling. No race record is on file for the horse itself.",
      sireAndStudFee: "Speightstown stands at WinStar. Stud fee on file in Stayblz: $40,000.",
      damsBreakdown: "1st Dam Holiday Blues. 2nd Dam Deputy Cures Blues.",
      estimatedValue: { range: "$40,000 – $80,000", label: "AI valuation estimate", why: ["Sire stud fee on file."], text: "AI valuation estimate from the facts on file." },
      markdown: "## Pedigree rundown\nHip 98.",
      strengths: [],
      notChecked: [],
    },
  };

  before(async () => {
    process.env.STAYBLZ_AI_API_KEY = "test-stayblz-key";
    process.env.STAYBLZ_AI_BASE_URL = "https://api.x.ai/v1";
    process.env.STAYBLZ_AI_MODEL = "grok-3-mini";
    global.fetch = async (url, init) => {
      const target = String(url);
      if (target.startsWith("http://127.0.0.1") || target.startsWith("http://localhost")) return originalFetch(url, init);
      let parsed = null;
      try {
        parsed = new URL(target);
      } catch {
        parsed = null;
      }
      const host = parsed ? parsed.hostname.toLowerCase() : "";
      if (parsed && parsed.protocol === "https:" && (host === "fasigtipton.com" || host.endsWith(".fasigtipton.com")) && parsed.pathname.toLowerCase().endsWith(".pdf")) {
        pdfFetches += 1;
        return new Response(catalogPdf, { status: 200, headers: { "content-type": "application/pdf" } });
      }
      calls.push({ url: target, body: JSON.parse(init.body) });
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify(scripted.json) } }],
          usage: { prompt_tokens: 11, completion_tokens: 7 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    database = await installDatabase(supabase);
    db = database.db;
    await db.query("insert into auth.users(id, email) values ($1, $2)", [jay, "jay@example.test"]);
    await db.query("update accounts set email=$2, first_name='Jay', last_name='Admin' where id=$1", [jay, "jay@example.test"]);
    await db.query(
      `insert into stallions (owner_id, owner_name, owner_confirmed_at, status, name, breed, farm, location, region, season_year, fee_cents, published_at)
       values ($1, 'Jay Admin', now(), 'published', 'Speightstown', 'thoroughbred', 'WinStar Farm', 'Versailles KY', 'US-KY', 2026, 4000000, now())`,
      [jay],
    );
    await db.query(
      `insert into stallions (owner_id, owner_name, owner_confirmed_at, status, name, breed, farm, location, region, season_year, fee_cents, published_at)
       values ($1, 'Jay Admin', now(), 'published', 'Jess Good Candy', 'quarter_horse', 'Candy Farm', 'Ada OK', 'US-OK', 2026, null, now())`,
      [jay],
    );
    const house = (await db.query("insert into auction_houses (name, slug, breed) values ('Fasig-Tipton', 'fasig-tipton', 'TB') returning id")).rows[0].id;
    const sale = (await db.query(
      "insert into auction_sales (house_id, breed, sale_code, name, year, source, start_date) values ($1, 'TB', 'oct-2020', 'October Yearling Sale', 2020, 'test', '2020-10-26') returning id",
      [house],
    )).rows[0].id;
    const hip = (await db.query(
      `insert into auction_hips (sale_id, breed, hip, hip_num, horse_name, sex, color, foaling_year, sire, dam, damsire, consignor, source_pdf_url, extracted_text)
       values ($1, 'TB', '98', 98, 'Panther Island', 'colt', 'bay', 2019, 'Speightstown', 'Holiday Blues', 'Ghostzapper', 'Eaton Sales', 'https://www.fasigtipton.com/catalogs/2020/1026/98.pdf', $2) returning id`,
      [sale, catalogText],
    )).rows[0].id;
    const comp = (await db.query(
      `insert into auction_hips (sale_id, breed, hip, hip_num, horse_name, sex, color, foaling_year, sire, dam, damsire, consignor)
       values ($1, 'TB', '12', 12, 'Holiday Comp', 'filly', 'bay', 2018, 'Speightstown', 'Other Dam', 'Ghostzapper', 'Eaton Sales') returning id`,
      [sale],
    )).rows[0].id;
    await db.query(
      "insert into sales_history (hip_id, sale_id, hip, status, price, buyer, source, sale_date) values ($1, $2, '12', 'sold', 175000, 'Stored Buyer', 'test', '2020-10-26')",
      [comp, sale],
    );
    const unsold = (await db.query(
      `insert into auction_hips (sale_id, breed, hip, hip_num, horse_name, sire, dam)
       values ($1, 'TB', '13', 13, 'Unsold Comp', 'Speightstown', 'Holiday Blues') returning id`,
      [sale],
    )).rows[0].id;
    await db.query(
      "insert into sales_history (hip_id, sale_id, hip, status, price, source) values ($1, $2, '13', 'rna', null, 'test')",
      [unsold, sale],
    );
    admin = auth.createSession({ id: jay, username: "jay@example.test", displayName: "Jay Admin", role: "admin", email: "jay@example.test" });
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    origin = "http://127.0.0.1:" + server.address().port;
    void hip;
  });

  after(async () => {
    global.fetch = originalFetch;
    delete process.env.STAYBLZ_AI_API_KEY;
    delete process.env.STAYBLZ_AI_BASE_URL;
    delete process.env.STAYBLZ_AI_MODEL;
    if (admin) auth.destroySession(admin);
    if (server) await new Promise((resolve) => server.close(resolve));
    if (database) await database.close();
  });

  async function call(path, body) {
    const response = await fetch(origin + path, {
      method: "POST",
      headers: { Authorization: "Bearer " + admin, "Content-Type": "application/json", "User-Agent": "StayblzTest/1" },
      body: JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  }

  function lastFacts() {
    const sent = calls.at(-1);
    assert.ok(sent, "expected a model call");
    return JSON.parse(sent.body.messages[1].content);
  }

  test("speed-index suffixes are stripped and catalog dams are read from the page", () => {
    assert.equal(hipAnalysis.stripSpeedIndex("Jess Good Candy SI 96"), "Jess Good Candy");
    assert.equal(hipAnalysis.stripSpeedIndex("Sumokin SI 103"), "Sumokin");
    const tb = hipAnalysis.extractCatalogFacts(catalogText, "https://www.fasigtipton.com/catalogs/2020/1026/98.pdf", 1, "stored");
    assert.equal(tb.textOnFile, true);
    assert.match(tb.firstDamText, /HOLIDAY\s+BLUES/i);
    assert.match(tb.secondDamText, /DEPUTY\s+CURES\s+BLUES/i);
    const qh = hipAnalysis.extractCatalogFacts(qhText, "https://heritageplace.com/session.pdf", 1, "stored");
    assert.match(qh.firstDamText, /SUMOKIN/i);
    assert.match(qh.secondDamText, /Bye Bye Baby Goodbye/i);
    assert.equal(workflowFeature("hip-analysis"), "sale_hip_analyze");
    const body = normalizeWorkflowBody("sale_hip_analyze", { hip: "98", catalog_page_url: "https://www.fasigtipton.com/catalogs/2020/1026/98.pdf", damsire: "Ghostzapper" });
    assert.equal(body.hipNumber, "98");
    assert.equal(body.catalogPageUrl, "https://www.fasigtipton.com/catalogs/2020/1026/98.pdf");
    assert.equal(body.damSire, "Ghostzapper");
  });

  test("hip analysis uses the stored catalog page, stallion fee, and real sale comps", async () => {
    hipAnalysis.clearHipCatalogTextCache();
    const hip = await call("/api/ai/hip-analysis", {
      saleId: (await db.query("select id from auction_sales where sale_code = 'oct-2020'")).rows[0].id,
      hipNumber: "98",
      horseName: "Panther Island",
      sire: "Speightstown",
      dam: "Holiday Blues",
      damsire: "Ghostzapper",
    });
    assert.equal(hip.status, 200, JSON.stringify(hip.data));
    assert.equal(hip.data.usage.feature, "sale_hip_analyze");
    assert.equal(hip.data.summary, "Panther Island is the catalog yearling on file.");
    assert.match(hip.data.pedigreeRundown, /Speightstown/);
    assert.match(hip.data.sireAndStudFee, /\$40,000/);
    assert.equal(hip.data.estimatedValue.label, "AI valuation estimate");
    assert.match(hip.data.markdown, /Pedigree rundown/);
    assert.equal(hip.data.catalogPageOnFile, true);
    assert.equal(hip.data.stallionOnFile.studFee, "$40,000");
    assert.equal(hip.data.stallionOnFile.farm, "WinStar Farm");
    assert.equal(hip.data.saleComps.length, 1);
    assert.equal(Number(hip.data.saleComps[0].price), 175000);
    assert.equal(hip.data.saleComps[0].horseName, "Holiday Comp");
    const facts = lastFacts();
    assert.equal(facts.catalog.textOnFile, true);
    assert.match(facts.catalog.excerpt, /HOLIDAY\s+BLUES/i);
    assert.equal(facts.stallion.studFee, "$40,000");
    assert.equal(facts.stallion.studFeeOnFile, true);
    assert.equal(facts.saleComps.length, 1);
    assert.equal(Number(facts.saleComps[0].price), 175000);
    assert.equal(JSON.stringify(facts).includes("extracted_text"), false);
    assert.match(calls.at(-1).body.messages[0].content, /Stud fee not on file in Stayblz/);
    assert.match(calls.at(-1).body.messages[0].content, /no prior sale result is on file/);
  });

  test("a missing stud fee is stated and never guessed, including SI suffixes", async () => {
    scripted = {
      json: {
        summary: "Gunsumoke is the catalog colt.",
        pedigreeRundown: "Gunsumoke by Jess Good Candy.",
        raceRecord: "Yearling on the page.",
        sireAndStudFee: "The sire is popular.",
        damsBreakdown: "1st Dam Sumokin. 2nd Dam Bye Bye Baby Goodbye.",
        estimatedValue: { range: "$10,000 – $20,000", why: ["Catalog page."], text: "Estimate from the page." },
        notChecked: [],
      },
    };
    const hip = await call("/api/ai/sale-hip", {
      hip: "609",
      horse: "Gunsumoke",
      sire: "Jess Good Candy SI 96",
      dam: "Sumokin SI 103",
      catalogPageText: qhText,
    });
    assert.equal(hip.status, 200, JSON.stringify(hip.data));
    assert.match(hip.data.sireAndStudFee, /Stud fee not on file in Stayblz/);
    assert.equal(hip.data.stallionOnFile.studFeeOnFile, false);
    assert.equal(hip.data.stallionOnFile.studFee, "Stud fee not on file in Stayblz");
    const facts = lastFacts();
    assert.equal(facts.stallion.studFee, "Stud fee not on file in Stayblz");
    assert.equal(facts.stallion.name, "Jess Good Candy");
    assert.equal(facts.catalog.textOnFile, true);
    assert.match(facts.catalog.firstDamText, /SUMOKIN/i);
    assert.equal(facts.saleComps.length, 0);
  });

  test("catalog PDF text is cached after the first read", async () => {
    hipAnalysis.clearHipCatalogTextCache();
    pdfFetches = 0;
    const first = await hipAnalysis.loadCatalogFacts({
      catalogPageUrl: "https://www.fasigtipton.com/catalogs/2020/1026/98.pdf",
      catalogPageNumber: 1,
      hip: "98",
      hipNum: 98,
    });
    const second = await hipAnalysis.loadCatalogFacts({
      catalogPageUrl: "https://www.fasigtipton.com/catalogs/2020/1026/98.pdf",
      catalogPageNumber: 1,
      hip: "98",
      hipNum: 98,
    });
    assert.equal(first.textOnFile, true);
    assert.equal(second.textOnFile, true);
    assert.equal(pdfFetches, 1);
    assert.match(first.excerpt, /SPEIGHTSTOWN|Speightstown/i);
  });
});
