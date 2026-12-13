// Upcoming Auctions hub: facts from public pages, the flag, watches, and featured photos.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.AUCTION_FETCH_GAP_MS = "0";
process.env.FEATURE_AUCTIONS_HUB = "on";

const { installDatabase } = require("./support/pgrest.cjs");
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const parse = require("../dist/lib/auction/hubParse");
const robots = require("../dist/lib/auction/robots");
const alerts = require("../dist/lib/auction/hubAlerts");
const storage = require("../dist/lib/auction/storage");

const member = "11111111-1111-4111-8111-111111111111";
const admin = "44444444-4444-4444-8444-444444444444";
const tokens = new Map();
let server, origin, database, store;

const TODAY = "2026-12-13";

before(async () => {
  store = storage.memoryAuctionStore();
  storage.setAuctionStore(store);
  database = await installDatabase(supabase);
  const db = database.db;
  for (const [id, first, role] of [
    [member, "Mina", "member"],
    [admin, "Ada", "admin"],
  ]) {
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, first.toLowerCase() + "@example.test"]);
    await db.query("update accounts set email=$2, first_name=$3 where id=$1", [id, first.toLowerCase() + "@example.test", first]);
    tokens.set(id, auth.createSession({ id, username: first, displayName: first, role, email: first.toLowerCase() + "@example.test" }));
  }
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});
after(async () => {
  storage.setAuctionStore(null);
  for (const token of tokens.values()) auth.destroySession(token);
  if (server) await new Promise((resolve) => server.close(resolve));
  if (database) await database.close();
});

async function call(user, path, { body, method, raw, type } = {}) {
  const response = await fetch(origin + path, {
    method: method ?? (body || raw ? "POST" : "GET"),
    headers: {
      ...(user ? { Authorization: "Bearer " + tokens.get(user) } : {}),
      ...(raw ? { "Content-Type": type || "text/csv" } : body ? { "Content-Type": "application/json" } : {}),
    },
    ...(raw ? { body: raw } : body ? { body: JSON.stringify(body) } : {}),
    redirect: "manual",
  });
  const data = await response.json().catch(() => ({}));
  return { status: response.status, data };
}

test("robots.txt is obeyed and a captcha counts as blocked", () => {
  const file = "User-agent: *\nDisallow: /private\nAllow: /sales\n";
  assert.equal(robots.robotsAllows(file, "StayblzArchiveBot/1.0", "/sales/"), true);
  assert.equal(robots.robotsAllows(file, "StayblzArchiveBot/1.0", "/private/x"), false);
  assert.equal(robots.crawlBlocked(403, ""), true);
  assert.equal(robots.crawlBlocked(200, '<html><meta http-equiv="refresh" content="0;/.well-known/sgcaptcha/?r=">'), true);
  assert.equal(robots.crawlBlocked(200, "<html>January Sale</html>"), false);
});

test("company pages yield sale facts and not news copy", () => {
  const keen = parse.parseKeeneland(
    "Upcoming In Person January Horses of All Ages Sale Jan. 11 - 12, 2027 Online Catalog",
    TODAY,
  );
  assert.equal(keen.length, 1);
  assert.equal(keen[0].breed, "TB");
  assert.equal(keen[0].startDate, "2027-01-11");
  assert.equal(keen[0].endDate, "2027-01-12");
  assert.equal(keen[0].format, "live");
  assert.equal(keen[0].status, "catalog_posted");

  const obs = parse.parseObs("2027 Winter Mixed Sale January 26, 2027 238 horses catalog", TODAY);
  assert.equal(obs[0].location, "Ocala, FL");
  assert.equal(obs[0].hipCount, 238);
  assert.equal(obs[0].breed, "TB");

  const fasig = parse.parseFasig("2027 Calendar Jan 14 - 19 Online January Digital Sale Bidding Open", TODAY);
  assert.equal(fasig[0].format, "digital");
  assert.equal(fasig[0].status, "bidding_open");
  assert.equal(fasig[0].name.includes("has developed"), false);

  const heritage = parse.parseHeritage("Winter Mixed Sale January 14, 15 & 16, 2027 Catalog NOW Online! Summer Mixed Online Sale June 1, 2 & 3, 2027", TODAY);
  assert.equal(heritage.length, 2);
  assert.equal(heritage.every((sale) => sale.breed === "QH"), true);
  assert.equal(heritage[1].format, "digital");

  const ruidoso = parse.parseRuidoso("NEW MEXICO BRED YEARLING SALE AUGUST 15, 2026 RUIDOSO SELECT YEARLING SALE SEPTEMBER 4 & 5, 2026", TODAY);
  assert.equal(parse.upcomingOnly(ruidoso, TODAY).length, 0);
  assert.equal(ruidoso[0].status, "results");

  const los = parse.parseLosAlamitos("Los Alamitos Equine Sale March 20-21, 2027 catalog", TODAY);
  assert.equal(los[0].breed, "QH");
  assert.equal(los[0].catalogUrl.includes("Catalogs.aspx"), true);
  assert.equal(parse.parseLosAlamitos("MAKELOTSAMONEY TOPS THE SALE AT $190,000", TODAY).length, 0);

  const hips = parse.parseHipTable('<table><tr><th>Hip</th><th>Horse</th><th>Sex</th><th>Year</th><th>Sire</th><th>Dam</th><th>Consignor</th></tr><tr><td><a href="https://heritageplace.com/catalogs/12">12</a></td><td>Dash Queen</td><td>Mare</td><td>2022</td><td>Fast Dash</td><td>Queen Bee</td><td>Ranch</td></tr></table>');
  assert.equal(hips[0].linkUrl, "https://heritageplace.com/catalogs/12");
  assert.equal(hips[0].year, 2022);
});

test("the hub is on by default and 404 when the flag is off", async () => {
  const calendar = await call(null, "/api/auctions");
  assert.equal(calendar.status, 200);
  assert.equal(calendar.data.auctionsHub, true);
  assert.deepEqual(calendar.data.sales, []);
  process.env.FEATURE_AUCTIONS_HUB = "off";
  assert.equal((await call(null, "/api/auctions")).status, 404);
  assert.equal((await call(admin, "/api/admin/auctions/sales", { body: { company: "obs", breed: "TB", name: "Hidden" } })).status, 404);
  process.env.FEATURE_AUCTIONS_HUB = "on";
});

test("staff can enter a sale by hand or CSV, and a QH company cannot list a TB sale", async () => {
  assert.equal((await call(null, "/api/admin/auctions/sales", { body: { company: "obs", breed: "TB", name: "Nope" } })).status, 401);
  const made = await call(admin, "/api/admin/auctions/sales", {
    body: { company: "obs", breed: "TB", name: "March Sale", startDate: "2027-03-09", endDate: "2027-03-11", location: "Ocala, FL", format: "live", catalogUrl: "https://obscatalog.com/", status: "upcoming", sessions: "3 sessions" },
  });
  assert.equal(made.status, 201, JSON.stringify(made.data));
  const crossed = await call(admin, "/api/admin/auctions/sales", { body: { company: "heritage-place", breed: "TB", name: "Wrong breed", startDate: "2027-06-01" } });
  assert.notEqual(crossed.status, 201);
  const csv = await call(admin, "/api/admin/auctions/import", {
    raw: "company,name,breed,startDate,endDate,format,catalogUrl,status\nkeeneland,January Horses of All Ages Sale,TB,2027-01-11,2027-01-12,live,https://www.keeneland.com/sales/,upcoming\n",
  });
  assert.equal(csv.status, 201, JSON.stringify(csv.data));
  const calendar = await call(null, "/api/auctions?breed=TB");
  assert.deepEqual(calendar.data.sales.map((sale) => sale.name).sort(), ["January Horses of All Ages Sale", "March Sale"]);
  assert.equal((await call(null, "/api/auctions?breed=QH")).data.sales.length, 0);
  const page = await call(null, `/api/auctions/${made.data.id}`);
  assert.equal(page.status, 200);
  assert.equal(page.data.og.title.includes("March Sale"), true);
  assert.equal(page.data.og.description.includes("Ocala"), true);
  assert.equal(JSON.stringify(page.data).includes("write-up"), false);
});

test("a hip links out, matches a Stayblz horse, and can be watched", async () => {
  const sale = (await call(null, "/api/auctions?breed=TB")).data.sales.find((row) => row.name === "March Sale");
  await database.db.query(
    "insert into racing_horses (name, country, foaled_year, sire, dam, breed) values ('Dash Queen', 'US', 2022, 'Fast Dash', 'Queen Bee', 'thoroughbred')",
  );
  const saved = await call(admin, `/api/admin/auctions/sales/${sale.id}/hips`, {
    body: { hips: [{ hip: "12", horseName: "Dash Queen", sex: "mare", year: 2022, sire: "Fast Dash", dam: "Queen Bee", consignor: "Ranch", linkUrl: "https://obscatalog.com/2027/1/12" }] },
  });
  assert.equal(saved.status, 201, JSON.stringify(saved.data));
  const hips = await call(null, `/api/auctions/${sale.id}/hips`);
  assert.equal(hips.data.hips[0].horseId.length, 36);
  assert.equal(hips.data.hips[0].linkUrl, "https://obscatalog.com/2027/1/12");
  const hipPage = await call(null, `/api/auctions/hips/${hips.data.hips[0].id}`);
  assert.equal(hipPage.data.og.title, "Dash Queen · Hip 12");
  assert.equal((await call(null, `/api/auctions/hips/${hips.data.hips[0].id}/watch`)).status, 401);
  const watch = await call(member, `/api/auctions/hips/${hips.data.hips[0].id}/watch`, { body: {} });
  assert.equal(watch.status, 201);
  const night = new Date("2026-12-14T05:30:00Z");
  assert.equal(alerts.quietHours(night), true);
  await alerts.queueHubAlert({ accountId: member, targetKey: `hip:${hips.data.hips[0].id}`, line: "Hip 12 was updated.", link: "/auctions/hips/x", now: night });
  await alerts.queueHubAlert({ accountId: member, targetKey: `hip:${hips.data.hips[0].id}`, line: "Catalog link changed.", link: "/auctions/hips/x", now: new Date(night.getTime() + 60_000) });
  const queued = await database.db.query("select lines from hub_alert_queue where account_id = $1", [member]);
  assert.equal(queued.rows.length, 1);
  assert.equal(queued.rows[0].lines.length, 2);
  assert.equal(await alerts.flushHubAlerts(night), 0);
});

test("featured placement shows only the seller's uploaded photo", async () => {
  const sale = (await call(null, "/api/auctions?breed=TB")).data.sales.find((row) => row.name === "March Sale");
  const hip = (await call(null, `/api/auctions/${sale.id}/hips`)).data.hips[0];
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xdb, 0x00, 0x43, 0x00, 0xff, 0xd9]);
  assert.equal((await call(member, `/api/auctions/hips/${hip.id}/photos`, { raw: jpeg, type: "image/jpeg" })).status, 403);
  await database.db.query("update hub_hips set seller_id = $2, featured_until = now() + interval '7 days' where id = $1", [hip.id, member]);
  const photo = await call(member, `/api/auctions/hips/${hip.id}/photos`, { raw: jpeg, type: "image/jpeg" });
  assert.equal(photo.status, 201, JSON.stringify(photo.data));
  const featured = await call(null, "/api/auctions/featured");
  assert.equal(featured.data.featured.length, 1);
  assert.equal(featured.data.featured[0].photos.length, 1);
  assert.equal(featured.data.featured[0].photos[0].url.includes(photo.data.id), true);
  const file = await call(null, `/api/auctions/hips/${hip.id}/photos/${photo.data.id}`);
  assert.equal(file.status, 302);
});
