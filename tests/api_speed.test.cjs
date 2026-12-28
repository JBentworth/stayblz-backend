// Speed and cache safety for the live bottlenecks: share 302 vs crawler HTML, listing/photo
// cache headers, 304, racing search, updates isolation, claim-game status isolation.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FRESH_CACHE = "on";
process.env.USER_CACHE = "on";
process.env.AUTH_SITE_URL = "https://stayblz-app.com";
process.env.FEATURE_CATALOG_ANY_HORSE = "on";
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { marketplaceFiles } = require("../dist/lib/marketplaceMedia");
const { clearFreshCache } = require("../dist/lib/freshCache");
const { clearUserCache } = require("../dist/lib/userCache");
const { clearMarketplacePublicCache } = require("../dist/lib/marketplacePublicCache");

const seller = "11111111-1111-4111-8111-111111111111";
const ann = "a1111111-1111-4111-8111-111111111111";
const ben = "b2222222-2222-4222-8222-222222222222";
const stored = new Map();
const realGet = marketplaceFiles.get;
let server, origin, database, db, annToken, benToken, storageGets = 0;

const seg = (marker, body) => {
  const b = Buffer.from(body, "latin1");
  const head = Buffer.from([0xff, marker, 0, 0]);
  head.writeUInt16BE(b.length + 2, 2);
  return Buffer.concat([head, b]);
};
const JPEG = Buffer.concat([
  Buffer.from([0xff, 0xd8]),
  seg(0xe0, "JFIF\0\x01\x01\0\0\x01\0\x01\0\0"),
  seg(0xdb, "table"),
  Buffer.concat([seg(0xda, "\x01\x01\0\0\x3f\0"), Buffer.from([0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56])]),
  Buffer.from([0xff, 0xd9]),
]);

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id,email) values($1,$2),($3,$4),($5,$6)", [
    seller, "seller@example.test",
    ann, "ann@example.test",
    ben, "ben@example.test",
  ]);
  await db.query("update accounts set first_name='Ann', last_name='Archer' where id=$1", [ann]);
  await db.query("update accounts set first_name='Ben', last_name='Bishop' where id=$1", [ben]);
  await db.query(
    `insert into billing_methods (account_id, type, provider, provider_ref, brand, last4, exp_month, exp_year, test, status)
     values ($1, 'card', 'test', 'tok_visa', 'visa', '4242', 12, 2030, true, 'active')`,
    [ann],
  );
  marketplaceFiles.get = async (key) => {
    storageGets += 1;
    return { body: stored.get(key), contentType: "" };
  };
  annToken = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" });
  benToken = auth.createSession({ id: ben, username: "ben@example.test", displayName: "Ben Bishop", role: "member", email: "ben@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});
after(async () => {
  marketplaceFiles.get = realGet;
  auth.destroySession(annToken);
  auth.destroySession(benToken);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function listing(name) {
  const { rows } = await db.query(
    `insert into marketplace_listings(seller_id,seller_name,name,price,breed,discipline,horse_type,gender,color,age,height_in,location,description)
     values($1,'Alice Seller',$2,100000,'thoroughbred','flat-racing','racehorse','gelding','bay',4,66,'Lexington, Kentucky','Sound.') returning id`,
    [seller, name],
  );
  return rows[0].id;
}
let n = 0;
async function photo(listingId) {
  const key = `marketplace/${seller}/speed-${++n}`;
  stored.set(key, JPEG);
  const { rows } = await db.query(
    "insert into marketplace_files(listing_id,seller_id,kind,storage_key,content_type,size_bytes,position) values($1,$2,'photo',$3,'image/jpeg',100,0) returning id",
    [listingId, seller, key],
  );
  return rows[0].id;
}

test("human share visits 302 without waiting on a missing listing; crawlers still 404", async () => {
  const missing = "99999999-9999-4999-8999-999999999999";
  const human = await fetch(origin + `/api/share/marketplace/${missing}`, {
    headers: { "User-Agent": "Mozilla/5.0" },
    redirect: "manual",
  });
  assert.equal(human.status, 302);
  assert.equal(human.headers.get("location"), `https://stayblz-app.com/marketplace/${missing}`);
  assert.equal(human.headers.get("cache-control"), "private, no-store");
  const crawler = await fetch(origin + `/api/share/marketplace/${missing}`, {
    headers: { "User-Agent": "facebookexternalhit/1.1" },
  });
  assert.equal(crawler.status, 404);
});

test("crawler share HTML is cached and keeps the asking price", async () => {
  clearMarketplacePublicCache();
  clearFreshCache();
  const id = await listing("Foal In Utero");
  await photo(id);
  const first = await fetch(origin + `/api/share/marketplace/${id}`, { headers: { "User-Agent": "facebookexternalhit/1.1" } });
  const html = await first.text();
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("cache-control"), "public, max-age=300");
  assert.match(html, /Foal In Utero — \$100,000 \| Stayblz/);
  await db.query("update marketplace_listings set name='Changed Name', price=1 where id=$1", [id]);
  const cached = await fetch(origin + `/api/share/marketplace/${id}`, { headers: { "User-Agent": "facebookexternalhit/1.1" } });
  assert.match(await cached.text(), /Foal In Utero — \$100,000 \| Stayblz/);
  clearMarketplacePublicCache();
  clearFreshCache();
  const fresh = await fetch(origin + `/api/share/marketplace/${id}`, { headers: { "User-Agent": "facebookexternalhit/1.1" } });
  assert.match(await fresh.text(), /Changed Name — \$1 \| Stayblz/);
});

test("public listing detail keeps its shape and sends stale-while-revalidate", async () => {
  clearFreshCache();
  const id = await listing("Cache Horse");
  const first = await fetch(origin + `/api/public/marketplace/listings/${id}`);
  const body = await first.json();
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("cache-control"), "public, max-age=60, stale-while-revalidate=120");
  assert.equal(body.listing.name, "Cache Horse");
  assert.equal(body.listing.price, 100000);
  assert.equal("email" in body.listing, false);
  await db.query("update marketplace_listings set name='Later Name' where id=$1", [id]);
  const cached = await fetch(origin + `/api/public/marketplace/listings/${id}`);
  assert.equal((await cached.json()).listing.name, "Cache Horse");
  clearFreshCache();
  const fresh = await fetch(origin + `/api/public/marketplace/listings/${id}`);
  assert.equal((await fresh.json()).listing.name, "Later Name");
});

test("public photos send ETag, honor If-None-Match, and reuse cached bytes", async () => {
  clearMarketplacePublicCache();
  storageGets = 0;
  const id = await listing("Photo Horse");
  const fileId = await photo(id);
  const first = await fetch(origin + `/api/public/marketplace/photos/${fileId}`);
  const bytes = Buffer.from(await first.arrayBuffer());
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("cache-control"), "public, max-age=86400, stale-while-revalidate=604800");
  const etag = first.headers.get("etag");
  assert.match(etag ?? "", /^"[0-9a-f]+"$/);
  assert.ok(bytes.length > 0);
  const getsAfterMiss = storageGets;
  const second = await fetch(origin + `/api/public/marketplace/photos/${fileId}`);
  assert.equal(second.status, 200);
  assert.equal(storageGets, getsAfterMiss, "repeat photo hit skips storage");
  const notModified = await fetch(origin + `/api/public/marketplace/photos/${fileId}`, {
    headers: { "If-None-Match": etag },
  });
  assert.equal(notModified.status, 304);
  assert.equal((await notModified.arrayBuffer()).byteLength, 0);
  assert.equal(notModified.headers.get("etag"), etag);
});

test("public racing search and other public GETs send short shared caching", async () => {
  const search = await fetch(origin + "/api/public/racing/search?q=flightline");
  assert.equal(search.status, 200);
  assert.equal(search.headers.get("cache-control"), "public, max-age=60, stale-while-revalidate=300");
  const body = await search.json();
  assert.ok(Array.isArray(body.horses));
  for (const path of [
    "/api/public/racing-overview",
    "/api/public/racing/leaders",
    "/api/catalog/recent",
    "/api/public/marketplace",
  ]) {
    const res = await fetch(origin + path);
    assert.equal(res.status, 200, path);
    const expected = path === "/api/public/racing-overview"
      ? "public, max-age=60, stale-while-revalidate=300"
      : "public, max-age=30, stale-while-revalidate=60";
    assert.equal(res.headers.get("cache-control"), expected, path);
  }
});

test("updates stay private and never share a signed-in feed with a guest", async () => {
  clearFreshCache();
  await db.query(
    `insert into site_updates(slug, kind, title, summary, body, items, status, audience, published_at)
     values
       ('public-speed', 'update', 'Public note', 'Everyone.', 'Body', '[]'::jsonb, 'published', 'public', now()),
       ('members-speed', 'update', 'Members note', 'Members.', 'Body', '[]'::jsonb, 'published', 'members', now())`,
  );
  const guest = await fetch(origin + "/api/updates");
  const guestBody = await guest.json();
  assert.equal(guest.status, 200);
  assert.equal(guest.headers.get("cache-control"), "private, no-store");
  assert.equal(guestBody.signedIn, false);
  assert.equal(guestBody.updates.some((item) => item.slug === "members-speed"), false);
  const member = await fetch(origin + "/api/updates", { headers: { Authorization: "Bearer " + annToken } });
  const memberBody = await member.json();
  assert.equal(member.headers.get("cache-control"), "private, no-store");
  assert.equal(memberBody.signedIn, true);
  assert.equal(memberBody.updates.some((item) => item.slug === "members-speed"), true);
  const guestAgain = await fetch(origin + "/api/updates");
  const guestAgainBody = await guestAgain.json();
  assert.equal(guestAgainBody.signedIn, false);
  assert.equal(guestAgainBody.updates.some((item) => item.slug === "members-speed"), false);
});

test("claim-game status stays per user and is not publicly cached", async () => {
  clearUserCache();
  const guest = await fetch(origin + "/api/claim-game/status");
  assert.equal(guest.status, 401);
  const annStatus = await fetch(origin + "/api/claim-game/status", { headers: { Authorization: "Bearer " + annToken } });
  const benStatus = await fetch(origin + "/api/claim-game/status", { headers: { Authorization: "Bearer " + benToken } });
  const annBody = await annStatus.json();
  const benBody = await benStatus.json();
  assert.equal(annStatus.status, 200);
  assert.equal(benStatus.status, 200);
  assert.equal(annStatus.headers.get("cache-control"), "private, no-store");
  assert.equal(benStatus.headers.get("cache-control"), "private, no-store");
  assert.equal(annBody.hasPaymentMethod, true);
  assert.equal(benBody.hasPaymentMethod, false);
  const annAgain = await fetch(origin + "/api/claim-game/status", { headers: { Authorization: "Bearer " + annToken } });
  assert.equal((await annAgain.json()).hasPaymentMethod, true);
});

test("dashboard growth stays signed-in and private", async () => {
  const guest = await fetch(origin + "/api/dashboard/growth");
  assert.equal(guest.status, 401);
  const mine = await fetch(origin + "/api/dashboard/growth", { headers: { Authorization: "Bearer " + annToken } });
  assert.equal(mine.status, 200);
  assert.equal(mine.headers.get("cache-control"), "no-store");
  const body = await mine.json();
  assert.equal(body.referral.code, ann);
  const other = await fetch(origin + "/api/dashboard/growth", { headers: { Authorization: "Bearer " + benToken } });
  assert.equal((await other.json()).referral.code, ben);
});
