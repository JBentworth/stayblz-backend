// Public Marketplace listing read and Facebook / social Open Graph HTML.
// Signed-out visitors can open an active listing. Private seller contact stays off the card.
// Missing, removed, and inactive-seller listings are 404. Share HTML is escaped.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.AUTH_SITE_URL = "https://stayblz-app.com";
const { app } = require("../dist/app");
const { supabase } = require("../dist/lib/supabase");
const { marketplaceFiles } = require("../dist/lib/marketplaceMedia");
const {
  marketplaceShareDescription,
  marketplaceShareHtml,
  marketplaceShareTitle,
} = require("../dist/lib/marketplaceShare");

const seller = "11111111-1111-4111-8111-111111111111";
const inactive = "22222222-2222-4222-8222-222222222222";
const stored = new Map();
const realGet = marketplaceFiles.get;
let server, origin, database;

before(async () => {
  database = await installDatabase(supabase);
  await database.db.query("insert into auth.users(id,email) values($1,$2),($3,$4)", [
    seller,
    "seller-secret@example.test",
    inactive,
    "gone-secret@example.test",
  ]);
  await database.db.query("update accounts set first_name='Alice', last_name='Seller', email=$2 where id=$1", [
    seller,
    "seller-secret@example.test",
  ]);
  await database.db.query("update accounts set status='suspended', email=$2 where id=$1", [inactive, "gone-secret@example.test"]);
  marketplaceFiles.get = async (key) => ({ body: stored.get(key), contentType: "" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});
after(async () => {
  marketplaceFiles.get = realGet;
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

const get = async (path, headers = {}, redirect = "follow") => {
  const res = await fetch(origin + path, { headers, redirect });
  const buf = Buffer.from(await res.arrayBuffer());
  const text = buf.toString("utf8");
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }
  return { status: res.status, headers: res.headers, text, data };
};
const crawler = { "User-Agent": "facebookexternalhit/1.1" };

async function listing(owner, name, extra = {}) {
  const { rows } = await database.db.query(
    `insert into marketplace_listings(seller_id,seller_name,name,price,breed,discipline,horse_type,gender,color,age,height_in,location,description)
     values($1,$2,$3,$4,'thoroughbred','flat-racing','racehorse','gelding','bay',4,66,'Lexington, Kentucky',$5) returning id`,
    [owner, extra.sellerName ?? "Alice Seller", name, extra.price ?? 45000, extra.description ?? "Sound gelding. Call 555-0100 or seller-secret@example.test."],
  );
  return rows[0].id;
}

let n = 0;
async function file(listingId, kind, owner = seller, size = { width: 800, height: 600 }) {
  const key = `marketplace/${owner}/share-${++n}`;
  stored.set(key, Buffer.from("photo"));
  const { rows } = await database.db.query(
    "insert into marketplace_files(listing_id,seller_id,kind,storage_key,content_type,size_bytes,position,width,height) values($1,$2,$3,$4,'image/jpeg',100,0,$5,$6) returning id",
    [listingId, owner, kind, key, size.width, size.height],
  );
  return rows[0].id;
}

const PRIVATE = ["seller-secret@example.test", "gone-secret@example.test", "555-0100", seller, inactive, "seller_id", "sellerId"];

test("signed-out visitors can read an active listing without private seller contact", async () => {
  const id = await listing(seller, 'Ace "Star" & Co');
  const photo = await file(id, "photo");
  await database.db.query(
    "insert into marketplace_files(listing_id,seller_id,kind,storage_key,content_type,size_bytes,position,file_name) values($1,$2,'document',$3,'application/pdf',100,0,'Vet.pdf')",
    [id, seller, `marketplace/${seller}/share-doc`],
  );

  const r = await get(`/api/public/marketplace/listings/${id}`);
  assert.equal(r.status, 200);
  const card = r.data.listing;
  assert.equal(card.id, id);
  assert.equal(card.name, 'Ace "Star" & Co');
  assert.equal(card.breed, "thoroughbred");
  assert.equal(card.discipline, "flat-racing");
  assert.equal(card.type, "racehorse");
  assert.equal(card.gender, "gelding");
  assert.equal(card.color, "bay");
  assert.equal(card.age, 4);
  assert.equal(card.foaledYear, null);
  assert.equal(card.sire, null);
  assert.equal(card.dam, null);
  assert.equal(card.heightIn, 66);
  assert.equal(card.location, "Lexington, Kentucky");
  assert.equal(card.price, 45000);
  assert.match(card.description, /Sound gelding/);
  assert.equal(card.sellerName, "Alice Seller");
  assert.equal(card.sellerHandle, null);
  assert.deepEqual(card.verifiedFacts, []);
  assert.equal(card.photos.length, 1);
  assert.equal(card.photos[0].id, photo);
  assert.equal(card.photos[0].url, `https://stayblz-app.com/api/public/marketplace/photos/${photo}`);
  assert.equal(card.photoUrl, card.photos[0].url);
  assert.equal(card.shareUrl, `https://stayblz-app.com/marketplace/${id}`);
  assert.equal("documents" in card, false);
  assert.equal("mine" in card, false);
  assert.equal("email" in card, false);
  assert.equal("phone" in card, false);
  for (const secret of [seller, inactive, "seller_id", "sellerId"]) assert.equal(r.text.includes(secret), false, secret);

  // Browse, media, inquiries, saves, and edits stay signed-in.
  for (const path of [
    "/api/marketplace/listings",
    `/api/marketplace/listings/${id}`,
    `/api/marketplace/media/${photo}`,
  ])
    assert.equal((await get(path)).status, 401, path);
  const message = await fetch(origin + `/api/marketplace/listings/${id}/message`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ body: "Is this horse still available?", clientId: "33333333-3333-4333-8333-333333333333" }),
  });
  assert.equal(message.status, 401);
});

test("missing, removed, and inactive listings are 404", async () => {
  const live = await listing(seller, "Still For Sale");
  const gone = await listing(seller, "Removed Horse");
  await database.db.query("delete from marketplace_listings where id=$1", [gone]);
  const hidden = await listing(inactive, "Suspended Seller", { sellerName: "Gone Seller" });

  for (const path of [
    `/api/public/marketplace/listings/${gone}`,
    `/api/public/marketplace/listings/${hidden}`,
    "/api/public/marketplace/listings/99999999-9999-4999-8999-999999999999",
    "/api/public/marketplace/listings/not-an-id",
    `/api/share/marketplace/${gone}`,
    `/api/share/marketplace/${hidden}`,
    "/api/share/marketplace/99999999-9999-4999-8999-999999999999",
    "/api/share/marketplace/not-an-id",
  ]) {
    const r = await get(path, crawler);
    assert.equal(r.status, 404, path);
    assert.equal(r.data.error, "Listing not found.");
    const human = await get(path, { "User-Agent": "Mozilla/5.0" }, "manual");
    if (path.startsWith("/api/share/marketplace/") && !path.endsWith("not-an-id")) {
      const id = path.slice("/api/share/marketplace/".length);
      assert.equal(human.status, 302, path);
      assert.equal(human.headers.get("location"), `https://stayblz-app.com/marketplace/${id}`);
    } else {
      assert.equal(human.status, 404, path);
    }
  }
  assert.equal((await get(`/api/public/marketplace/listings/${live}`)).status, 200);
});

test("Open Graph HTML is escaped, uses listing facts, and falls back without sire, dam, or photo", async () => {
  const bare = await listing(seller, 'Quote "Horse" <b>');
  const pictured = await listing(seller, "Photo Horse");
  const photo = await file(pictured, "photo");
  const unsized = await listing(seller, "Unsized Photo");
  await file(unsized, "photo", seller, { width: null, height: null });

  const fallback = await get(`/api/share/marketplace/${bare}`, crawler);
  assert.equal(fallback.status, 200);
  assert.match(fallback.headers.get("content-type"), /text\/html/);
  assert.match(fallback.headers.get("vary") ?? "", /User-Agent/i);
  assert.match(fallback.text, /property="og:type" content="website"/);
  assert.match(fallback.text, /property="og:site_name" content="Stayblz"/);
  assert.match(fallback.text, /property="og:title" content="Quote &quot;Horse&quot; &lt;b&gt; — \$45,000 \| Stayblz"/);
  assert.equal(fallback.text.includes("<b>"), false);
  assert.match(fallback.text, /Thoroughbred · 4 years old · Gelding · Lexington, Kentucky/);
  assert.match(fallback.text, /View full pedigree, race record, photos &amp; details on Stayblz\./);
  assert.match(fallback.text, /property="og:image" content="https:\/\/stayblz-app.com\/api\/public\/brand.png"/);
  assert.match(fallback.text, /property="og:image:secure_url" content="https:\/\/stayblz-app.com\/api\/public\/brand.png"/);
  assert.match(fallback.text, /property="og:image:alt" content="Quote &quot;Horse&quot; &lt;b&gt;"/);
  assert.match(fallback.text, /property="og:image:width" content="1200"/);
  assert.match(fallback.text, /property="og:image:height" content="630"/);
  assert.match(fallback.text, new RegExp(`property="og:url" content="https://stayblz-app.com/marketplace/${bare}"`));
  assert.match(fallback.text, /twitter:card" content="summary_large_image"/);
  assert.equal(fallback.text.includes("http-equiv=\"refresh\""), false);
  for (const secret of PRIVATE) assert.equal(fallback.text.includes(secret), false, secret);
  assert.equal(fallback.text.includes("Call 555"), false);

  const withPhoto = await get(`/api/share/marketplace/${pictured}`, crawler);
  assert.match(withPhoto.text, new RegExp(`property="og:image" content="https://stayblz-app.com/api/public/marketplace/photos/${photo}"`));
  assert.match(withPhoto.text, new RegExp(`property="og:image:secure_url" content="https://stayblz-app.com/api/public/marketplace/photos/${photo}"`));
  assert.match(withPhoto.text, /property="og:image:alt" content="Photo Horse"/);
  assert.match(withPhoto.text, /property="og:image:width" content="800"/);
  assert.match(withPhoto.text, /property="og:image:height" content="600"/);
  assert.match(withPhoto.text, /property="og:title" content="Photo Horse — \$45,000 \| Stayblz"/);

  const unknownSize = await get(`/api/share/marketplace/${unsized}`, crawler);
  assert.equal(unknownSize.text.includes("og:image:width"), false);
  assert.equal(unknownSize.text.includes("og:image:height"), false);

  const facebook = await get(`/api/share/marketplace/${pictured}`, crawler);
  assert.equal(facebook.status, 200);
  assert.match(facebook.text, /og:title/);
  assert.equal(facebook.text.includes("http-equiv=\"refresh\""), false);
  const facebot = await get(`/api/share/marketplace/${pictured}`, { "User-Agent": "Facebot" });
  assert.equal(facebot.status, 200);
  assert.equal(facebot.text.includes("http-equiv=\"refresh\""), false);

  const human = await get(`/api/share/marketplace/${pictured}`, { "User-Agent": "Mozilla/5.0" }, "manual");
  assert.equal(human.status, 302);
  assert.equal(human.headers.get("location"), `https://stayblz-app.com/marketplace/${pictured}`);
  assert.equal(human.text.includes("og:title"), false);
});

test("share title includes a formatted asking price and never invents a missing sire, dam, or price", () => {
  assert.equal(marketplaceShareTitle({ name: "Foal In Utero", sire: null, dam: null, price: 100000 }), "Foal In Utero — $100,000 | Stayblz");
  assert.equal(marketplaceShareTitle({ name: "Northern Ledger", sire: "Tapit", dam: "Leslie's Lady", price: 45000 }), "Northern Ledger (Tapit × Leslie's Lady) — $45,000 | Stayblz");
  assert.equal(marketplaceShareTitle({ name: "Northern Ledger", sire: "Tapit", dam: null }), "Northern Ledger (Tapit) — Stayblz");
  assert.equal(marketplaceShareTitle({ name: "Northern Ledger", sire: null, dam: "Leslie's Lady" }), "Northern Ledger (Leslie's Lady) — Stayblz");
  assert.equal(marketplaceShareTitle({ name: "Northern Ledger", sire: null, dam: null }), "Northern Ledger — Stayblz");
  assert.equal(marketplaceShareTitle({ name: "Northern Ledger", sire: null, dam: null, price: 0 }), "Northern Ledger — Stayblz");
  assert.equal(marketplaceShareTitle({ name: "Northern Ledger", sire: null, dam: null, price: null }), "Northern Ledger — Stayblz");
  assert.equal(
    marketplaceShareDescription({ breed: "quarter-horse", foaledYear: 2022, age: 4, gender: "filly", location: "Ocala, Florida" }),
    "Quarter Horse · 2022 foal · Filly · Ocala, Florida. View full pedigree, race record, photos & details on Stayblz.",
  );
  const html = marketplaceShareHtml(
    {
      id: "44444444-4444-4444-8444-444444444444",
      name: 'A & B <script>',
      breed: "thoroughbred",
      discipline: "flat-racing",
      type: "racehorse",
      gender: "mare",
      color: "bay",
      age: 5,
      foaledYear: null,
      sire: null,
      dam: null,
      heightIn: 64,
      location: 'Farm "A"',
      price: 100000,
      description: "<img src=x onerror=alert(1)>",
      photos: [],
      verifiedFacts: [],
      sellerName: "Pat",
      sellerHandle: null,
      featured: false,
      createdAt: "2026-12-23T00:00:00.000Z",
      photoUrl: null,
      shareUrl: "https://stayblz-app.com/marketplace/44444444-4444-4444-8444-444444444444",
    },
    { crawler: true },
  );
  assert.match(html, /A &amp; B &lt;script&gt; — \$100,000 \| Stayblz/);
  assert.match(html, /property="og:image:alt" content="A &amp; B &lt;script&gt;"/);
  assert.match(html, /property="og:image:secure_url"/);
  assert.equal(html.includes("http-equiv=\"refresh\""), false);
  assert.equal(html.includes("<script>"), false);
  assert.equal(html.includes("onerror"), false);
  assert.match(html, /Farm &quot;A&quot;/);
  assert.match(html, /brand\.png/);
});
