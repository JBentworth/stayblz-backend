const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.AUCTION_CALENDAR = "off";

const { installDatabase } = require("./support/pgrest.cjs");
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const calendar = require("../dist/lib/auction/publicCalendar");

const member = "11111111-1111-4111-8111-111111111111";
const boss = "55555555-5555-4555-8555-555555555555";
let server, origin, database, db;
const tokens = new Map();

const KEENELAND = `
  <h3>January Horses of All Ages Sale</h3><p>Jan. 11 - 12, 2027</p>
  <h3>September Yearling Sale</h3><p>Sept. 13 - 25, 2027</p>
  <p>Entries Close: Jan 04, 2027</p>
  <h3>Summer Horses of Racing Age Sale</h3><p>Jun. 2 - 3, 2028</p>
`;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, role] of [[member, "member"], [boss, "superadmin"]]) {
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, role + "@example.test"]);
    await db.query("update accounts set email=$2, first_name='Ada', last_name=$3 where id=$1", [id, role + "@example.test", role]);
    tokens.set(id, auth.createSession({ id, username: role, displayName: role, role, email: role + "@example.test" }));
  }
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  calendar.useCalendarLoader(null);
  for (const token of tokens.values()) auth.destroySession(token);
  if (server) await new Promise((resolve) => server.close(resolve));
  if (database) await database.close();
});

function call(user, path, method = "GET") {
  return fetch(origin + path, { method, headers: user ? { authorization: "Bearer " + tokens.get(user) } : {} }).then(async (response) => ({
    status: response.status,
    data: await response.json().catch(() => null),
  }));
}

test("verified sales are real links with one row per house, year, and code", () => {
  const keys = new Set();
  assert.ok(calendar.VERIFIED_SALES.length >= 40);
  for (const sale of calendar.VERIFIED_SALES) {
    const key = `${sale.houseSlug}:${sale.year}:${sale.saleCode}`;
    assert.equal(keys.has(key), false, key);
    keys.add(key);
    assert.match(sale.catalogUrl, /^https:\/\//);
    assert.match(sale.website, /^https:\/\//);
    assert.ok(sale.breed === "TB" || sale.breed === "QH");
    assert.equal(sale.year, Number(sale.start.slice(0, 4)));
    assert.ok(sale.start <= sale.end, sale.name);
    if (sale.listedHips != null) assert.ok(sale.listedHips > 0);
  }
  const breeds = new Set(calendar.VERIFIED_SALES.map((sale) => sale.breed));
  assert.deepEqual([...breeds].sort(), ["QH", "TB"]);
  assert.equal(calendar.startPublicCalendarSchedule(), false);
  assert.equal(calendar.saleWindow("2027-01-11", "2027-01-12", "2026-12-17"), "upcoming");
  assert.equal(calendar.saleWindow("2026-09-16", "2026-09-19", "2026-12-17"), "past");
  assert.equal(calendar.saleWindow("2026-12-17", "2026-12-17", "2026-12-17"), "live");
});

test("a page can add a newly posted sale, and a second pass does not duplicate rows", async () => {
  const read = calendar.readSourcePage("keeneland", KEENELAND);
  assert.ok(read.some((sale) => sale.saleCode === "jan-hoa" && sale.start === "2027-01-11"));
  assert.ok(read.some((sale) => sale.name === "Summer Horses of Racing Age Sale" && sale.year === 2028));
  assert.equal(read.some((sale) => /entries close/i.test(sale.name)), false);

  calendar.useCalendarLoader(async (url) => {
    if (url.includes("keeneland")) return KEENELAND;
    throw new Error("site down");
  });
  const first = await calendar.runPublicCalendar();
  assert.equal(first.sources.find((item) => item.id === "keeneland").status, "ok");
  assert.equal(first.sources.find((item) => item.id === "heritage-place").status, "down");
  const count = await db.query("select count(*)::int as n from auction_sales");
  const second = await calendar.runPublicCalendar();
  const again = await db.query("select count(*)::int as n from auction_sales");
  assert.equal(again.rows[0].n, count.rows[0].n);
  assert.equal(second.created, 0);
  const keeneland = await db.query(
    "select s.name, s.listed_hips, h.breed from auction_sales s join auction_houses h on h.id = s.house_id where h.slug = 'keeneland' and s.sale_code = 'summer-horses-of-racing-age-sale'",
  );
  assert.equal(keeneland.rows[0].name, "Summer Horses of Racing Age Sale");
  assert.equal(keeneland.rows[0].breed, "TB");
  const heritage = await db.query("select count(*)::int as n from auction_sales s join auction_houses h on h.id = s.house_id where h.slug = 'heritage-place'");
  assert.ok(heritage.rows[0].n >= 1);
  const hips = await db.query("select listed_hips from auction_sales where sale_code = 'winter' and listed_hips is not null");
  assert.equal(hips.rows[0].listed_hips, 1063);

  const open = await call(null, "/api/auction/sales?pageSize=100");
  assert.equal(open.status, 200);
  assert.ok(open.data.sales.some((sale) => sale.name === "January Horses of All Ages Sale" && sale.when === "upcoming" && sale.start_date === "2027-01-11"));
  const winter = open.data.sales.find((sale) => sale.breed === "QH" && sale.name === "Winter Mixed Sale");
  assert.equal(winter.start_date, "2027-01-14");
  assert.equal(winter.hipCount, 1063);
  assert.equal(open.data.sales.some((sale) => sale.name === "Los Alamitos Equine Sale"), false);
  const los = await db.query("select s.id from auction_sales s join auction_houses h on h.id = s.house_id where h.slug = 'los-alamitos' limit 1");
  const detail = await call(null, `/api/auction/sales/${los.rows[0].id}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.data.listed, false);
  assert.equal(detail.data.sale.house.phone, "714-236-1755");
  assert.equal(detail.data.sale.house.email, "office@pcqhra.com");
  assert.match(detail.data.sale.house.websiteUrl, /losalamitosequinesale\.com/);
  const ruidoso = await db.query("select s.id from auction_sales s join auction_houses h on h.id = s.house_id where h.slug = 'ruidoso' and s.sale_code = 'nm-bred' limit 1");
  const nm = await call(null, `/api/auction/sales/${ruidoso.rows[0].id}`);
  assert.equal(nm.data.sale.house.phone, "575-378-4474");
  assert.equal(nm.data.sale.house.email, "dreed@raceruidoso.com");
  assert.match(nm.data.sale.house.websiteUrl, /raceruidoso\.com/);
  assert.ok(open.data.sales[0].when === "upcoming" || open.data.sales[0].when === "live");
  assert.equal((await call(member, "/api/admin/auction/calendar", "POST")).status, 403);
  const manual = await call(boss, "/api/admin/auction/calendar", "POST");
  assert.equal(manual.status, 200);
  assert.equal(manual.data.created, 0);
});
