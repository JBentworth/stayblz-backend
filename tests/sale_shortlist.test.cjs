const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.SALE_SHORTLIST_PRICE_CENTS = "4900";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");

const ann = "a1111111-1111-4111-8111-111111111111";
const ben = "b2222222-2222-4222-8222-222222222222";
let database, db, server, origin, token, other, sale, emptySale;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id, email) values ($1, $2), ($3, $4)", [ann, "ann@example.test", ben, "ben@example.test"]);
  await db.query("update accounts set email='ann@example.test', first_name='Ann', last_name='Archer' where id=$1", [ann]);
  await db.query("update accounts set email='ben@example.test', first_name='Ben', last_name='Bishop' where id=$1", [ben]);
  await db.query(
    `insert into billing_methods (account_id, type, provider, provider_ref, brand, last4, exp_month, exp_year, test, status)
     values ($1, 'card', 'test', 'tok_visa', 'visa', '4242', 12, 2030, true, 'active')`,
    [ann],
  );
  const house = (await db.query(
    "insert into auction_houses (name, slug, breed) values ('Test House', 'test-house', 'QH') returning id",
  )).rows[0].id;
  sale = (await db.query(
    "insert into auction_sales (house_id, breed, sale_code, name, year, source) values ($1, 'QH', 'sd1', 'Ruidoso Select', 2026, 'test') returning id",
    [house],
  )).rows[0].id;
  emptySale = (await db.query(
    "insert into auction_sales (house_id, breed, sale_code, name, year, source) values ($1, 'QH', 'sd2', 'Empty Select', 2026, 'test') returning id",
    [house],
  )).rows[0].id;
  const filly = (await db.query(
    `insert into auction_hips (sale_id, breed, hip, hip_num, horse_name, sex, color, foaling_year, sire, dam, damsire, state_bred, consignor, barn, source_pdf_url)
     values ($1, 'QH', '12', 12, 'Real Filly', 'filly', 'bay', 2024, 'Real Sire', 'Real Dam', 'Real Damsire', 'NM', 'Real Barn', '4', 'https://example.com/catalog/12.pdf') returning id`,
    [sale],
  )).rows[0].id;
  const colt = (await db.query(
    `insert into auction_hips (sale_id, breed, hip, hip_num, horse_name, sex, color, foaling_year, sire, dam, state_bred)
     values ($1, 'QH', '40', 40, 'Real Colt', 'colt', 'sorrel', 2023, 'Other Sire', 'Other Dam', '') returning id`,
    [sale],
  )).rows[0].id;
  await db.query(
    "insert into sales_history (hip_id, sale_id, hip, status, price, source) values ($1, $2, '12', 'sold', 10000, 'test'), ($3, $2, '40', 'sold', 80000, 'test')",
    [filly, sale, colt],
  );
  token = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" });
  other = auth.createSession({ id: ben, username: "ben@example.test", displayName: "Ben Bishop", role: "member", email: "ben@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  auth.destroySession(token);
  auth.destroySession(other);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, { method = "GET", body, who = token, headers = {} } = {}) {
  const response = await fetch(origin + path, {
    method,
    headers: { Authorization: "Bearer " + who, "Content-Type": "application/json", "User-Agent": "StayblzTest/1", ...headers },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const buffer = Buffer.from(await response.arrayBuffer());
  const type = response.headers.get("content-type") || "";
  const data = type.includes("json") ? JSON.parse(buffer.toString("utf8")) : null;
  return { status: response.status, data, buffer, type };
}

const createBody = (over = {}) => ({
  approvedPricing: true,
  buyerProfile: "qh_racing",
  budgetBand: "under_15",
  incentiveFilters: ["State-Bred"],
  ageSexFilters: { sexes: ["filly"], ageMin: 1, ageMax: 3 },
  ...over,
});

test("pricing names the Stayblz price and whether a card or bank is on file", async () => {
  const open = await call("/api/shortlist-workbooks/pricing");
  assert.equal(open.status, 200);
  assert.equal(open.data.priceCents, 4900);
  assert.equal(open.data.priceDisplay, "$49 per sale workbook");
  assert.equal(open.data.featureKey, "sale_shortlist_workbook");
  assert.equal(open.data.hasPaymentMethod, true);
  assert.equal(open.data.paymentMethodSetupUrl, "/billing/methods");
  assert.equal(open.data.consent, null);
  const blocked = await call("/api/shortlist-workbooks/pricing", { who: other });
  assert.equal(blocked.data.hasPaymentMethod, false);
  const guest = await call("/api/shortlist-workbooks/pricing", { who: "nope" });
  assert.equal(guest.status, 401);
});

test("a workbook needs an approved price and a card or US bank, then uses only catalog hips", async () => {
  const refused = await call(`/api/auctions/${sale}/shortlist-workbooks`, { method: "POST", body: createBody({ approvedPricing: false }) });
  assert.equal(refused.status, 400);
  assert.equal(refused.data.code, "pricing_approval_required");
  const noCard = await call(`/api/auctions/${sale}/shortlist-workbooks`, { method: "POST", who: other, body: createBody() });
  assert.equal(noCard.status, 402);
  assert.equal(noCard.data.code, "PAYMENT_METHOD_REQUIRED");
  assert.equal(noCard.data.setupUrl, "/billing/methods");
  const made = await call(`/api/auctions/${sale}/shortlist-workbooks`, { method: "POST", body: createBody() });
  assert.equal(made.status, 201, JSON.stringify(made.data));
  assert.equal(made.data.workbook.priceCents, 4900);
  assert.equal(made.data.workbook.priceDisplay, "$49 per sale workbook");
  assert.equal(made.data.items.length, 1);
  assert.equal(made.data.items[0].horseName, "Real Filly");
  assert.equal(made.data.items[0].sire, "Real Sire");
  assert.equal(made.data.items[0].catalogPageUrl, "https://example.com/catalog/12.pdf");
  assert.equal(made.data.items[0].equibaseUrl, "");
  assert.equal(made.data.items[0].performanceRecord, "");
  assert.equal(made.data.items[0].estPriceLowCents, null);
  assert.equal(made.data.items[0].estPriceHighCents, null);
  assert.equal(made.data.items[0].actualHammerCents, 1000000);
  assert.equal(made.data.items.some((item) => item.horseName === "Real Colt"), false);
  assert.match(made.data.catalogNote, /catalog|budget|Blank prices/i);
  const consent = await db.query(
    "select user_id, feature_key, price_summary, price_cents, billing_unit, ip_address, user_agent from paid_feature_consents where user_id=$1 order by accepted_at desc limit 1",
    [ann],
  );
  assert.equal(consent.rows.length, 1);
  assert.equal(consent.rows[0].feature_key, "sale_shortlist_workbook");
  assert.equal(consent.rows[0].price_summary, "$49 per sale workbook");
  assert.equal(consent.rows[0].price_cents, 4900);
  assert.equal(consent.rows[0].billing_unit, "per sale workbook");
  assert.equal(consent.rows[0].user_agent, "StayblzTest/1");
  assert.ok(consent.rows[0].ip_address);
  const hidden = await call(`/api/shortlist-workbooks/${made.data.workbook.id}`, { who: other });
  assert.equal(hidden.status, 404);
  const listed = await call(`/api/auctions/${sale}/shortlist-workbooks`);
  assert.equal(listed.data.workbooks.length, 1);
  assert.equal(listed.data.workbooks[0].kpis.totalPicks, 1);
  const empty = await call(`/api/auctions/${emptySale}/shortlist-workbooks`, { method: "POST", body: createBody({ incentiveFilters: [], ageSexFilters: {} }) });
  assert.equal(empty.status, 201);
  assert.deepEqual(empty.data.items, []);
  assert.match(empty.data.catalogNote, /aren't imported/);
});

test("hips can be added, updated, removed, and exported without invented prices", async () => {
  const made = await call(`/api/auctions/${emptySale}/shortlist-workbooks`, {
    method: "POST",
    body: createBody({ buyerProfile: "barrel_performance", budgetBand: "50_plus", incentiveFilters: [], ageSexFilters: {} }),
  });
  const id = made.data.workbook.id;
  const added = await call(`/api/shortlist-workbooks/${id}/items`, {
    method: "POST",
    body: { horseName: "Hand Added", hipNumber: "7", sessionLabel: "Session 2" },
  });
  assert.equal(added.status, 201);
  assert.equal(added.data.item.horseName, "Hand Added");
  assert.equal(added.data.item.estPriceLowCents, null);
  assert.equal(added.data.item.pricingRationale.includes("invent"), false);
  const itemId = added.data.item.id;
  const patched = await call(`/api/shortlist-workbooks/${id}/items/${itemId}`, {
    method: "PATCH",
    body: { status: "bid", maxBidCents: 2000000, actualHammerCents: 1800000, saleDayNotes: "Vet clean", rank: 1 },
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.data.item.status, "bid");
  assert.equal(patched.data.item.maxBidCents, 2000000);
  assert.equal(patched.data.item.saleDayNotes, "Vet clean");
  const detail = await call(`/api/shortlist-workbooks/${id}`);
  assert.equal(detail.data.kpis.bidCount, 1);
  assert.equal(detail.data.kpis.totalHammerSpentCents, 1800000);
  const file = await call(`/api/shortlist-workbooks/${id}/export.xlsx`);
  assert.equal(file.status, 200);
  assert.match(file.type, /spreadsheetml/);
  assert.equal(file.buffer.subarray(0, 2).toString(), "PK");
  const xml = file.buffer.toString("utf8");
  assert.match(xml, /Sale-Day Shortlist/);
  assert.match(xml, /By Session &amp; Hip Order/);
  assert.match(xml, /Price Breakdown &amp; Comps/);
  assert.match(xml, /Incentive Reference/);
  assert.match(xml, /Methodology &amp; Sources/);
  assert.match(xml, /COUNTIF/);
  assert.match(xml, /SUM\(/);
  assert.match(xml, /Hand Added/);
  assert.doesNotMatch(xml, /Real Filly/);
  const removed = await call(`/api/shortlist-workbooks/${id}/items/${itemId}`, { method: "DELETE" });
  assert.equal(removed.status, 200);
  const afterDelete = await call(`/api/shortlist-workbooks/${id}`);
  assert.equal(afterDelete.data.items.length, 0);
});

test("a missing workbook table answers 503 instead of 500", async () => {
  await db.query("drop table if exists sale_shortlist_items, sale_shortlist_workbooks");
  const listed = await call("/api/shortlist-workbooks");
  assert.equal(listed.status, 503);
  assert.deepEqual(listed.data, { error: "shortlist_workbooks_unavailable" });
});
