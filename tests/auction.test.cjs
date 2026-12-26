// Auction archive: catalog parsers, TB/QH matching, and the public and superadmin endpoints.
// The database is in-memory. Catalog sites are not contacted; a stand-in answers the fetcher.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.AUCTION_FETCH_GAP_MS = "0";
process.env.AUCTION_INGEST_SCHEDULE = "";

const { installDatabase } = require("./support/pgrest.cjs");
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const facts = require("../dist/lib/auction/facts");
const parse = require("../dist/lib/auction/parse");
const pdfText = require("../dist/lib/auction/pdfText");
const http = require("../dist/lib/auction/http");
const storage = require("../dist/lib/auction/storage");
const ingest = require("../dist/lib/auction/ingest");
const schedule = require("../dist/lib/auction/schedule");

const member = "11111111-1111-4111-8111-111111111111";
const admin = "44444444-4444-4444-8444-444444444444";
const boss = "55555555-5555-4555-8555-555555555555";
const tokens = new Map();
let server, origin, database, db;
const store = storage.memoryAuctionStore();

const CATALOG = `Consigned by Hillcrest Farm, Agent
Chestnut Filly
March 7, 2025
By SAMPLE SIRE(2019). Black-type winner of $100,000, Example S. [G1].
Accredited Kentucky-bred.
1st dam
SAMPLE DAM, by Sample Damsire. Dam of 2 registered foals, 1 winner--
SAMPLE FOAL(f. by Other Horse). 2 wins at 3, 2024, $50,000, Sample S.
PRIVATEPATHTOKEN must stay in the extracted text only.
Barn
4
Hip No.
83
`;

function minimalPdf(text) {
  const escaped = text.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
  const lines = escaped.split("\n").map((line, i) => `${i === 0 ? "" : "T* "}(${line}) Tj`).join("\n");
  const stream = `BT /F1 12 Tf 72 720 Td\n${lines}\nET`;
  const objects = [
    "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n",
    "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n",
    "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj\n",
    `4 0 obj << /Length ${Buffer.byteLength(stream)} >> stream\n${stream}\nendstream endobj\n`,
    "5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n",
  ];
  let body = "%PDF-1.4\n";
  const offsets = [0];
  for (const object of objects) {
    offsets.push(Buffer.byteLength(body));
    body += object;
  }
  const xref = Buffer.byteLength(body);
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) body += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  body += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(body, "latin1");
}

const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xdb, 0x00, 0x43, 0x00, 0xff, 0xd9]);
const RESULTS = `<table><tr>
<td>Hip</td><td>Name</td><td>Color</td><td>Sex</td><td>Foaling Date</td><td>Sire</td><td>Dam</td><td>Damsire</td>
<td>Consignor</td><td>State</td><td>Barn</td><td>Buyer</td><td>Price</td><td>PS</td><td>Status</td><td>Out date</td>
</tr>
<tr><td>83</td><td>Catalog Star (IRE)</td><td>Ch</td><td>F</td><td>2024-03-15</td><td>Sample Sire</td><td>Sample Dam</td><td>Sample Damsire</td>
<td>Hillcrest Farm</td><td>KY</td><td>4</td><td>Hoppel</td><td>30000</td><td></td><td></td><td></td></tr>
<tr><td>2</td><td></td><td>B</td><td>C</td><td>2024-04-01</td><td>Other Sire</td><td>Other Dam</td><td>Third</td>
<td>Oak Lane</td><td>FL</td><td>5</td><td>27000</td><td>Not Sold</td><td></td><td></td><td></td></tr>
<tr><td>5</td><td>Gone Horse</td><td>Gr</td><td>G</td><td>2023-02-02</td><td>A</td><td>B</td><td>C</td>
<td>Oak Lane</td><td>FL</td><td>1</td><td>Withdrawn</td><td>Out</td><td></td><td>Out</td><td>2022-10-12</td></tr>
</table>`;

const ROBIN = `<table><tr>
<th>Hip</th><th>Horse</th><th>Foal Date</th><th>Color</th><th>Sex</th><th>Sire</th><th>Dam</th><th>Dam's Sire</th>
<th>Consignor</th><th>Notes</th><th>Photo</th><th>Video</th><th>Results</th><th>Price</th><th>Buyer</th>
</tr><tr>
<td>10</td><td>Dash Queen</td><td>3/1/2022</td><td>Sorrel</td><td>Mare</td><td>Fast Dash</td><td>Queen Bee</td><td>Royal Dash</td>
<td>Ruidoso Ranch</td><td>In foal to First Prize. AQHA 5987601</td>
<td><a href="https://catalogs.robinglenn.com/photos/10.jpg">photo</a></td>
<td><a href="https://www.youtube.com/watch?v=abc123">walk</a></td>
<td>Sold</td><td>$12,500</td><td>Jane Buyer</td>
</tr><tr>
<td>11</td><td>No Photo</td><td>3/1/2022</td><td>Bay</td><td>Mare</td><td>Fast Dash</td><td>Other</td><td>Royal Dash</td>
<td>Ruidoso Ranch</td><td></td>
<td><a href="https://www.equibase.com/secret.jpg">photo</a></td>
<td><a href="https://vimeo.com/99">breeze</a></td>
<td></td><td></td><td></td>
</tr></table>`;

const fetched = [];
function fakeFetch(url, init = {}) {
  const address = String(url);
  const headers = init.headers || {};
  fetched.push({ url: address, method: init.method || "GET", ua: headers["User-Agent"] || headers.get?.("User-Agent") });
  if (address.includes("equibase")) throw new Error("equibase was fetched");
  if (address.endsWith("fail-once.xls")) {
    if (!fakeFetch.failed) {
      fakeFetch.failed = true;
      return new Response("busy", { status: 503 });
    }
    return new Response(Buffer.from(RESULTS), { status: 200, headers: { "content-type": "text/html" } });
  }
  if (address.includes("Oct.xls") || address.endsWith(".xls"))
    return new Response(Buffer.from(RESULTS), { status: 200, headers: { "content-type": "text/html" } });
  if (address.endsWith(".pdf"))
    return new Response(minimalPdf("Trace-based catalog page"), {
      status: 200,
      headers: { "content-type": "application/pdf" },
    });
  if (address.endsWith(".jpg"))
    return new Response(jpeg, { status: 200, headers: { "content-type": "image/jpeg" } });
  if (address.endsWith(".mp4")) return new Response(null, { status: 200, headers: { "content-type": "video/mp4" } });
  if (address.includes("robinglenn.com"))
    return new Response(ROBIN, { status: 200, headers: { "content-type": "text/html" } });
  if (address.includes("youtube.com") || address.includes("vimeo.com"))
    return new Response("video-bytes", { status: 200 });
  return new Response("missing", { status: 404 });
}

before(async () => {
  storage.setAuctionStore(store);
  http.useAuctionHttp(fakeFetch);
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, first, last, role] of [
    [member, "Mina", "Member", "member"],
    [admin, "Ada", "Admin", "admin"],
    [boss, "Bea", "Boss", "superadmin"],
  ]) {
    const email = first.toLowerCase() + "@example.test";
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
    await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [id, email, first, last]);
    tokens.set(id, auth.createSession({ id, username: email, displayName: `${first} ${last}`, role, email }));
  }
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  http.useAuctionHttp(null);
  storage.setAuctionStore(null);
  for (const token of tokens.values()) auth.destroySession(token);
  if (server) await new Promise((resolve) => server.close(resolve));
  if (database) await database.close();
});

async function call(user, path, { body, method } = {}) {
  const response = await fetch(origin + path, {
    method: method ?? (body ? "POST" : "GET"),
    headers: { ...(user ? { Authorization: "Bearer " + tokens.get(user) } : {}), "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, data: await response.json().catch(() => ({})) };
}

test("name keys, breeds, and scores keep TB and QH apart", () => {
  assert.equal(facts.auctionNameKey("Catalog Star (IRE)"), "catalog star");
  assert.equal(facts.auctionNameKey("A.P. Indy"), "ap indy");
  assert.equal(facts.auctionNameKey("Tapit's Joy"), "tapits joy");
  assert.equal(facts.auctionBreed("quarter_horse"), "QH");
  assert.equal(facts.auctionBreed("harness"), null);
  assert.equal(facts.registrationKey("598-7601"), "5987601");
  const hip = { id: "h", breed: "QH", nameKey: "dash queen", year: 2022, sireKey: "fast dash", damKey: "queen bee", registrationKey: "5987601" };
  const same = { ...hip, id: "s" };
  assert.equal(facts.matchScore(hip, same).score, 1);
  assert.equal(facts.matchScore(hip, { ...same, breed: "TB" }), null);
  assert.equal(facts.matchScore({ ...hip, registrationKey: "" }, { ...same, registrationKey: "" }).method, "name_year");
  assert.equal(facts.matchScore({ ...hip, nameKey: "other", registrationKey: "" }, { ...same, nameKey: "dash queen", registrationKey: "" }).score, 0.9);
  assert.equal(facts.matchScore({ ...hip, nameKey: "", registrationKey: "" }, { ...same, nameKey: "dash queen", registrationKey: "" }).score, 0.96);
  const decided = facts.decideMatches([
    { id: "a", score: 0.96, method: "name_year" },
    { id: "b", score: 0.96, method: "name_year" },
  ]);
  assert.equal(decided.every((row) => !row.confirmed), true);
  assert.equal(facts.decideMatches([{ id: "a", score: 0.99, method: "name_year" }])[0].confirmed, true);
  assert.equal(facts.blockedCatalogHost("www.equibase.com"), true);
  assert.equal(facts.blockedCatalogHost("obscatalog.com"), false);
  assert.equal(schedule.startAuctionSchedule(), false);
});

test("OBS rows, a catalog page, and a Robinglenn table become facts", async () => {
  const started = Date.now();
  parse.factsFromSpreadsheet(Buffer.from("<table>" + "<tr>".repeat(20000)));
  assert.ok(Date.now() - started < 1000);
  const rows = parse.factsFromSpreadsheet(Buffer.from(RESULTS));
  assert.equal(rows.length, 3);
  assert.equal(rows[0].horseName, "Catalog Star (IRE)");
  assert.equal(rows[0].status, "sold");
  assert.equal(rows[0].price, 30000);
  assert.equal(rows[0].buyer, "Hoppel");
  assert.deepEqual(rows[1], expectRna(rows[1]));
  assert.equal(rows[1].status, "rna");
  assert.equal(rows[1].price, 27000);
  assert.equal(rows[1].buyer, "");
  assert.equal(rows[2].status, "out");
  assert.equal(rows[2].outDate, "2022-10-12");
  assert.equal(facts.parseDate("44324")?.slice(0, 4), "2021");

  const page = parse.factsFromCatalogText(CATALOG);
  assert.equal(page.hip, "83");
  assert.equal(page.sire, "Sample Sire");
  assert.equal(page.dam, "Sample Dam");
  assert.equal(page.damsire, "Sample Damsire");
  assert.equal(page.foalingDate, "2025-03-07");
  assert.equal(page.color, "Chestnut");
  assert.equal(page.sex, "filly");
  assert.equal(page.barn, "4");
  assert.equal(page.stateBred, "Kentucky");
  assert.equal(page.sireSummary.earnings, 100000);
  assert.ok(page.familyBlackType.some((row) => row.horse === "Sample Foal" && row.wins === 2 && row.earnings === 50000));

  const text = await pdfText.extractPdfText(minimalPdf("Trace-based catalog page"));
  assert.match(text, /Trace-based/);
  assert.equal(await pdfText.extractPdfText(Buffer.from("not a pdf")), "");

  const qh = parse.factsFromHtml(ROBIN);
  assert.equal(qh[0].horseName, "Dash Queen");
  assert.equal(qh[0].registrationNumber, "5987601");
  assert.equal(qh[0].inFoalTo, "First Prize");
  assert.equal(qh[0].photoUrl, "https://catalogs.robinglenn.com/photos/10.jpg");
  assert.equal(qh[0].videoKind, "walk_video");
  assert.equal(qh[0].price, 12500);
  assert.equal(qh[1].videoKind, "breeze");
  assert.equal(parse.obsHipPdf(2026, "147", "83"), "https://obscatalog.com/2026/147/83.pdf");
  assert.equal(parse.obsHipPhoto(2026, "147", "83"), "https://obscatalog.com/2026/147/83p.jpg");
  assert.equal(parse.heritageHipPdf(2026, "SPR", "4"), "https://heritageplace.com/sales_2026/SPR/HP26SPR-Hip4.pdf");
  assert.equal(parse.keenelandHipPdf("K24", "12"), "https://secure.keeneland.com/sales/K24/pdfs/12.pdf");
  assert.equal(parse.fasigHipPdf(2026, "0115", "9"), "https://www.fasigtipton.com/catalogs/2026/0115/9.pdf");
  assert.match(parse.robinglennPreview("3046", "11111111-1111-4111-8111-111111111111"), /catID=3046/);
});

function expectRna(row) {
  assert.equal(row.status, "rna");
  return row;
}

test("the catalog fetcher sends the Stayblz agent, waits, and retries", async () => {
  process.env.AUCTION_FETCH_GAP_MS = "30";
  fakeFetch.failed = false;
  const started = Date.now();
  const first = await http.catalogFetch("https://obscatalog.com/a.pdf");
  const second = await http.catalogFetch("https://obscatalog.com/fail-once.xls");
  assert.ok(Date.now() - started >= 30);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal(fetched.filter((call) => call.url.endsWith("fail-once.xls")).length, 2);
  assert.equal(fetched.at(-1).ua, "StayblzArchiveBot/1.0 (+https://stayblz-app.com)");
  await assert.rejects(() => http.catalogFetch("https://www.equibase.com/horse.pdf"), /not one Stayblz will fetch/);
  process.env.AUCTION_FETCH_GAP_MS = "0";
});

test("an OBS ingest stores the PDF and the photo, keeps the video as a link, and can be run again", async () => {
  fetched.length = 0;
  const parsed = ingest.parseIngestRequest({
    source: "obs",
    year: 2026,
    saleId: "147",
    name: "OBS Winter Mixed",
    resultsUrl: "https://obscatalog.com/OBSPAGES/Oct.xls",
    hips: ["83", "2"],
    startDate: "2026-01-26",
    endDate: "2026-01-28",
  });
  assert.equal("error" in parsed, false);
  const summary = await ingest.ingestSale(parsed.value);
  assert.equal(summary.hips, 2, JSON.stringify(summary));
  assert.equal(summary.results, 2);
  assert.equal(summary.pdfs, 2);
  assert.equal(summary.photos, 2);
  assert.equal(summary.videos, 2);
  assert.equal(summary.errors, 0);
  const again = await ingest.ingestSale(parsed.value);
  assert.equal(again.pdfs, 0, "a second run does not download the PDFs again");
  assert.equal(again.photos, 0);
  const hips = await db.query("select count(*)::int as n from auction_hips");
  assert.equal(hips.rows[0].n, 2);
  const photo = await db.query("select public_ok, private_storage_path, sha256, bytes from auction_media_links where type = 'photo' limit 1");
  assert.equal(photo.rows[0].public_ok, false);
  assert.ok(photo.rows[0].private_storage_path.endsWith(".jpg"));
  assert.equal(photo.rows[0].sha256.length, 64);
  const video = await db.query("select private_storage_path, url from auction_media_links where type = 'walk_video' limit 1");
  assert.equal(video.rows[0].private_storage_path, null);
  assert.match(video.rows[0].url, /\.mp4$/);
  assert.equal(fetched.some((call) => call.url.includes("equibase")), false);
  assert.equal(store.files.size >= 4, true);
});

test("public pages return facts only, and a new stallion is matched without crossing breeds", async () => {
  const hip = await db.query("select id, extracted_text from auction_hips where hip = '83'");
  const hidden = hip.rows[0].extracted_text;
  assert.match(hidden, /Trace-based/);
  const page = await call(null, `/api/auction/hips/${hip.rows[0].id}`);
  assert.equal(page.status, 200);
  const body = JSON.stringify(page.data);
  assert.equal(body.includes("Trace-based"), false);
  assert.equal(body.includes("private_storage_path"), false);
  assert.equal(body.includes("privateStoragePath"), false);
  assert.equal(body.includes("sha256"), false);
  assert.equal(body.includes("extracted_text"), false);
  assert.equal(page.data.hip.horseName, "Catalog Star (IRE)");
  assert.equal(page.data.hip.sire, "Sample Sire");
  assert.equal(page.data.hip.media.length, 0, "photos stay private until someone marks them public");
  assert.equal(page.data.hip.sale.breed, "TB");
  assert.equal(page.data.hip.sourceUrl, "https://obscatalog.com/2026/147/83.pdf");

  const sales = await call(null, "/api/auction/sales?breed=TB&pageSize=200");
  assert.equal(sales.status, 200);
  const obs = sales.data.sales.find((sale) => sale.name === "OBS Winter Mixed");
  assert.ok(obs, "a past sale with imported hips stays on the list");
  assert.ok(sales.data.sales[0].when === "upcoming" || sales.data.sales[0].when === "live");
  const found = await call(null, `/api/auction/sales/${obs.id}/hips?q=catalog`);
  assert.equal(found.data.hips.length, 1);
  assert.equal(found.data.hips[0].horseName, "Catalog Star (IRE)");
  const hipsPage = await fetch(origin + `/api/auction/sales/${obs.id}/hips?pageSize=1`);
  assert.equal(hipsPage.status, 200);
  assert.match(hipsPage.headers.get("cache-control") || "", /public/);
  const hipsBody = await hipsPage.json();
  assert.equal(hipsBody.hips.length, 1);
  assert.equal(hipsBody.total, 2);
  assert.equal(hipsBody.more, true);
  const hipsNext = await call(null, `/api/auction/sales/${obs.id}/hips?page=2&pageSize=1`);
  assert.equal(hipsNext.status, 200);
  assert.equal(hipsNext.data.hips.length, 1);
  assert.equal(hipsNext.data.page, 1);
  const saleDetail = await fetch(origin + `/api/auction/sales/${obs.id}`);
  assert.equal(saleDetail.status, 200);
  assert.match(saleDetail.headers.get("cache-control") || "", /public/);
  assert.match((await fetch(origin + "/api/auction/sales?pageSize=20")).headers.get("cache-control") || "", /public/);
  assert.equal((await call(null, "/api/auction/sales/00000000-0000-4000-8000-000000000000/hips")).status, 404);
  const quarter = await call(null, "/api/auction/sales?breed=QH&pageSize=200");
  assert.ok(quarter.data.sales.some((sale) => sale.name === "Winter Mixed Sale" && sale.start_date === "2027-01-14" && sale.hipCount === 1063));
  assert.equal(quarter.data.sales.some((sale) => sale.name === "Los Alamitos Equine Sale"), false);

  const horse = await db.query(
    `insert into racing_horses (name, country, foaled_year, sex, sire, dam, breed)
     values ('Catalog Star', 'US', 2024, 'filly', 'Sample Sire', 'Sample Dam', 'thoroughbred') returning id`,
  );
  const qh = await db.query(
    `insert into racing_horses (name, country, foaled_year, sex, sire, dam, breed)
     values ('Catalog Star', 'CA', 2024, 'filly', 'Sample Sire', 'Sample Dam', 'quarter_horse') returning id`,
  );
  const { rememberAuctionMatch } = require("../dist/lib/auction/match");
  await rememberAuctionMatch("horse", horse.rows[0].id);
  await rememberAuctionMatch("horse", qh.rows[0].id);
  const history = await call(null, `/api/horses/${horse.rows[0].id}/sales-history`);
  assert.equal(history.status, 200);
  assert.equal(history.data.sales.length, 1);
  assert.equal(history.data.sales[0].status, "sold");
  assert.equal(history.data.sales[0].price, 30000);
  assert.equal(history.data.sales[0].buyer, "Hoppel");
  assert.equal(history.data.sales[0].saleName, "OBS Winter Mixed");
  assert.equal(history.data.sales[0].house.breed, "TB");
  const racingPage = await call(null, `/api/public/racing/horses/${horse.rows[0].id}/sales-history`);
  assert.equal(racingPage.data.sales.length, 1);
  const crossed = await call(null, `/api/horses/${qh.rows[0].id}/sales-history`);
  assert.equal(crossed.data.sales.length, 0, "a quarter horse does not inherit a thoroughbred sale");

  const listed = await call(member, "/api/stallions", {
    body: {
      name: "Dash Queen",
      breed: "quarter_horse",
      registration: "5987601",
      foaled: 2022,
      color: "Sorrel",
      location: "Weatherford, Texas",
      region: "US-TX",
      seasonYear: 2026,
      methods: ["live_cover"],
      pedigree: { s: "Fast Dash", d: "Queen Bee" },
      confirm: true,
    },
  });
  assert.equal(listed.status, 201, JSON.stringify(listed.data));
  const qhSale = ingest.parseIngestRequest({
    source: "robinglenn",
    house: "los-alamitos",
    catId: "3046",
    uid: "11111111-1111-4111-8111-111111111111",
    year: 2024,
    name: "Los Alamitos Sale",
  });
  const qhIngest = await ingest.ingestSale(qhSale.value);
  assert.equal(qhIngest.photos, 1, "the conformation photo is stored");
  assert.equal(qhIngest.videos, 2, "walk and breeze stay links");
  assert.equal(fetched.some((call) => call.url.includes("youtube.com") && call.method !== "HEAD"), false);
  assert.equal((await call(null, `/api/stallions/${listed.data.stallion.id}/sales-history`)).status, 404, "a draft stallion stays hidden");
  const stallionHistory = await call(member, `/api/stallions/${listed.data.stallion.id}/sales-history`);
  assert.equal(stallionHistory.status, 200, JSON.stringify(stallionHistory.data));
  assert.equal(stallionHistory.data.sales[0].status, "sold");
  assert.equal(stallionHistory.data.sales[0].price, 12500);
  assert.equal(stallionHistory.data.sales[0].buyer, "Jane Buyer");
  const links = await db.query("select type, private_storage_path is not null as stored from auction_media_links where url like '%robinglenn%' or url like '%youtube%' or url like '%vimeo%'");
  assert.equal(links.rows.find((row) => row.type === "photo").stored, true);
  assert.equal(links.rows.filter((row) => row.type !== "photo").every((row) => !row.stored), true);
});

test("the review queue and signed photo links are superadmin only", async () => {
  const pending = await db.query(
    `insert into hip_matches (hip_id, horse_id, score, method, confirmed)
     select id, (select id from racing_horses where breed = 'quarter_horse' limit 1), 0.900, 'sire_dam_year', false
     from auction_hips where breed = 'QH' limit 1 returning id, hip_id`,
  );
  // That insert would cross breeds if the hip is QH and we used a QH horse. Use a real unconfirmed pair instead.
  if (!pending.rows[0]) {
    const hip = await db.query("select id from auction_hips where hip = '2'");
    const horse = await db.query("select id from racing_horses where breed = 'thoroughbred' limit 1");
    await db.query(
      "insert into hip_matches (hip_id, horse_id, score, method) values ($1, $2, 0.900, 'sire_dam_year')",
      [hip.rows[0].id, horse.rows[0].id],
    );
  }
  assert.equal((await call(null, "/api/admin/auction/matches")).status, 401);
  assert.equal((await call(admin, "/api/admin/auction/matches")).status, 403);
  const queue = await call(boss, "/api/admin/auction/matches");
  assert.equal(queue.status, 200);
  assert.ok(queue.data.matches.length >= 1);
  const open = queue.data.matches.find((row) => row.score === 0.9) ?? queue.data.matches[0];
  const rejected = await call(boss, `/api/admin/auction/matches/${open.id}`, { body: { decision: "reject" } });
  assert.equal(rejected.status, 200);
  assert.equal(rejected.data.match.rejected, true);
  assert.equal(rejected.data.match.reviewedBy, boss);

  const photo = await db.query("select id, private_storage_path from auction_media_links where type = 'photo' and private_storage_path is not null limit 1");
  assert.equal((await call(null, `/api/admin/auction/media/${photo.rows[0].id}/url`)).status, 401);
  assert.equal((await call(member, `/api/admin/auction/media/${photo.rows[0].id}/url`)).status, 403);
  const signed = await call(boss, `/api/admin/auction/media/${photo.rows[0].id}/url`);
  assert.equal(signed.status, 200);
  assert.match(signed.data.url, /^https:\/\/signed\.test\/auction-photos\//);
  assert.equal(signed.data.expiresIn, 120);
  assert.equal(JSON.stringify(signed.data).includes(photo.rows[0].private_storage_path) || signed.data.url.includes("auction-photos"), true);
  const video = await db.query("select id from auction_media_links where type = 'walk_video' limit 1");
  assert.equal((await call(boss, `/api/admin/auction/media/${video.rows[0].id}/url`)).status, 404);

  const started = await call(boss, "/api/admin/auction/ingest", {
    body: { source: "heritage", year: 2026, sale: "SPR", name: "Heritage Spring", hips: ["4"] },
  });
  assert.equal(started.status, 202);
  let job;
  for (let i = 0; i < 20 && job?.data?.status !== "done" && job?.data?.status !== "failed"; i++) {
    job = await call(boss, `/api/admin/auction/ingest/${started.data.jobId}`);
  }
  assert.equal(job.data.status, "done");
  assert.equal(job.data.counts.hips, 1);
  assert.equal(job.data.counts.pdfs, 1);
  assert.equal((await call(admin, "/api/admin/auction/ingest", { body: { source: "obs", year: 2026, saleId: "1", name: "No", hips: ["1"] } })).status, 403);
});

test("browser roles cannot read the archive tables; the API is the public path", async () => {
  await db.query("set role anon");
  await assert.rejects(() => db.query("select horse_name from auction_hips"), /permission denied/);
  await assert.rejects(() => db.query("select extracted_text from auction_hips"), /permission denied/);
  await assert.rejects(() => db.query("select private_storage_path from auction_media_links"), /permission denied/);
  await assert.rejects(() => db.query("select * from hip_matches"), /permission denied/);
  await assert.rejects(() => db.query("select status from sales_history"), /permission denied/);
  await db.query("reset role");
  const hip = await db.query("select id from auction_hips where hip = '83'");
  const page = await call(null, `/api/auction/hips/${hip.rows[0].id}`);
  assert.equal(page.status, 200);
  assert.equal(page.data.hip.horseName, "Catalog Star (IRE)");
});
