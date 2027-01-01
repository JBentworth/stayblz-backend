// The public Marketplace (/api/public/marketplace): cards anyone can read, with one photo each and nothing about the
// seller, and the photo route, which serves only pictures on listings and without camera data (GPS, owner's name).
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
const { withoutMetadata } = require("../dist/lib/photoMetadata");

const seller = "11111111-1111-4111-8111-111111111111";
const inactive = "22222222-2222-4222-8222-222222222222";
const STORE = "https://stayblz.com";
const stored = new Map();
const realGet = marketplaceFiles.get;
let server, origin, database;

before(async () => {
  database = await installDatabase(supabase);
  await database.db.query("insert into auth.users(id,email) values($1,$2),($3,$4)", [
    seller,
    "seller@example.test",
    inactive,
    "gone@example.test",
  ]);
  await database.db.query("update accounts set status='suspended' where id=$1", [inactive]);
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

const get = async (path) => {
  const res = await fetch(origin + path, { headers: { Origin: STORE } });
  const buf = Buffer.from(await res.arrayBuffer());
  return { status: res.status, headers: res.headers, buf, text: buf.toString("latin1") };
};
const list = async (query = "") => {
  const r = await get("/api/public/marketplace" + query);
  return { ...r, data: JSON.parse(r.buf.toString()) };
};
async function listing(name, minutesAgo = 0, owner = seller) {
  const { rows } = await database.db.query(
    `insert into marketplace_listings(seller_id,seller_name,name,price,breed,discipline,horse_type,gender,color,age,height_in,location,description,created_at)
     values($1,'Alice Seller',$2,45000,'thoroughbred','flat-racing','racehorse','gelding','bay',4,66,'Lexington, Kentucky','Call Alice on 555-0100',now()-make_interval(mins=>$3)) returning id`,
    [owner, name, minutesAgo],
  );
  return rows[0].id;
}
let n = 0;
async function file(listingId, kind, { type = "image/jpeg", body = JPEG, position = 0, poster = null, owner = seller } = {}) {
  const key = `marketplace/${owner}/file-${++n}`;
  stored.set(key, body);
  if (poster) stored.set(key + ".poster.jpg", poster);
  const { rows } = await database.db.query(
    "insert into marketplace_files(listing_id,seller_id,kind,storage_key,poster_key,content_type,size_bytes,position) values($1,$2,$3,$4,$5,$6,100,$7) returning id",
    [listingId, owner, kind, key, poster ? key + ".poster.jpg" : null, type, position],
  );
  return rows[0].id;
}

/* Small files built by hand, with private details in every place a camera or editor writes them. */
const seg = (marker, body) => {
  const b = Buffer.from(body, "latin1");
  const head = Buffer.from([0xff, marker, 0, 0]);
  head.writeUInt16BE(b.length + 2, 2);
  return Buffer.concat([head, b]);
};
const exif = (turn) => "Exif\0\0II*\0\x08\0\0\0\x01\0\x12\x01\x03\0\x01\0\0\0" + String.fromCharCode(turn) + "\0\0\0\0\0\0\0GPS-SECRET";
const SCAN = Buffer.concat([seg(0xda, "\x01\x01\0\0\x3f\0"), Buffer.from([0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56])]);
const jpegWith = (turn) =>
  Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    seg(0xe0, "JFIF\0\x01\x01\0\0\x01\0\x01\0\0"),
    seg(0xe1, exif(turn)),
    seg(0xe1, "http://ns.adobe.com/xap/1.0/\0XMP-SECRET"),
    seg(0xe2, "ICC_PROFILE\0\x01\x01colours"),
    seg(0xe2, "MPF\0SECOND-SECRET"),
    seg(0xed, "Photoshop 3.0\0IPTC-SECRET"),
    seg(0xfe, "COMMENT-SECRET"),
    seg(0xdb, "table"),
    SCAN,
    Buffer.from([0xff, 0xd9]),
    Buffer.from("TRAILING-SECRET"),
  ]);
const JPEG = jpegWith(6);
const pngChunk = (name, body) => {
  const size = Buffer.alloc(4);
  size.writeUInt32BE(body.length);
  return Buffer.concat([size, Buffer.from(name + body + "crc.", "latin1")]);
};
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  ...[["IHDR", "header"], ["eXIf", "GPS-SECRET"], ["tEXt", "Author SECRET"], ["iTXt", "XMP SECRET"], ["IDAT", "pixels"], ["IEND", ""]].map((c) => pngChunk(...c)),
  Buffer.from("TRAILING-SECRET"),
]);
const webpChunk = (name, body) => {
  const size = Buffer.alloc(4);
  size.writeUInt32LE(body.length);
  return Buffer.concat([Buffer.from(name), size, Buffer.from(body + (body.length % 2 ? "\0" : ""), "latin1")]);
};
const webpBody = Buffer.concat([webpChunk("VP8X", "\x1c\0\0\0\0\0\0\0\0\0"), webpChunk("VP8 ", "pixel"), webpChunk("EXIF", "GPS-SECRET"), webpChunk("XMP ", "SECRET")]);
const webpHead = Buffer.from("RIFF\0\0\0\0WEBP");
webpHead.writeUInt32LE(webpBody.length + 4, 4);
const WEBP = Buffer.concat([webpHead, webpBody]);

test("anyone gets the horses with one photo each, and nothing about the seller", async () => {
  const plain = await listing("No Photo", 3);
  const withPhotos = await listing("Two Photos", 2);
  const onlyVideo = await listing("Only Video", 1);
  await file(withPhotos, "video", { type: "video/mp4", position: 0, poster: JPEG });
  const first = await file(withPhotos, "photo", { position: 1 });
  await file(withPhotos, "photo", { position: 2 });
  await file(withPhotos, "document", { type: "application/pdf", position: 0 });
  const video = await file(onlyVideo, "video", { type: "video/mp4", poster: JPEG });

  const r = await list();
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("access-control-allow-origin"), STORE);
  assert.equal(r.headers.get("cross-origin-resource-policy"), "same-site", "only the photos themselves may be embedded");
  assert.equal(r.data.more, false);
  assert.deepEqual(r.data.listings.map((l) => l.id), [onlyVideo, withPhotos, plain], "newest first");
  const url = (id) => `https://stayblz-app.com/api/public/marketplace/photos/${id}`;
  assert.deepEqual(r.data.listings.map((l) => l.photoUrl), [url(video), url(first), null]);
  // The exact fields: adding one here is a decision to show it to everyone.
  assert.deepEqual(Object.keys(r.data.listings[0]).sort(), [
    "age", "breed", "broodmareSire", "color", "createdAt", "dam", "damSire", "discipline", "featured", "gender", "heightIn", "id", "location", "name", "photoUrl", "price", "sire", "type",
  ]);
  for (const secret of ["Alice", "555-0100", seller, "seller"]) assert.equal(r.text.includes(secret), false, secret);

  // The signed-in marketplace is still signed-in only.
  for (const path of ["/api/marketplace/listings", `/api/marketplace/listings/${plain}`, `/api/marketplace/media/${first}`])
    assert.equal((await get(path)).status, 401, path);
});

test("the photo route serves only pictures on listings, without camera data", async () => {
  const id = await listing("Photo Rules");
  const ok = await get(`/api/public/marketplace/photos/${await file(id, "photo")}`);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("content-type"), "image/jpeg");
  assert.equal(ok.headers.get("access-control-allow-origin"), STORE, 'works in <img crossorigin="anonymous">');
  assert.equal(ok.headers.get("cross-origin-resource-policy"), "cross-origin", "works in a plain <img> on the store too");
  assert.equal(ok.headers.get("cache-control"), "public, max-age=86400, stale-while-revalidate=604800");
  assert.match(ok.headers.get("etag") ?? "", /^"[0-9a-f]+"$/);
  assert.equal(ok.text.includes("SECRET"), false);
  const still = await get(`/api/public/marketplace/photos/${await file(id, "video", { type: "video/mp4", body: Buffer.from("the video"), poster: JPEG })}`);
  assert.equal(still.headers.get("content-type"), "image/jpeg", "a video's still frame, never the video");
  assert.equal(still.headers.get("cross-origin-resource-policy"), "cross-origin");
  assert.equal(still.headers.get("cache-control"), "public, max-age=86400, stale-while-revalidate=604800");
  for (const [what, hidden] of [
    ["unsaved upload", await file(null, "photo")],
    ["document", await file(id, "document", { type: "application/pdf" })],
    ["video without a still frame", await file(id, "video", { type: "video/mp4" })],
    ["photo that can't be cleaned", await file(id, "photo", { body: Buffer.from("\xff\xd8\xff\xe1broken GPS", "latin1") })],
    ["unknown", "99999999-9999-4999-8999-999999999999"],
    ["not an id", "x"],
    ["inactive seller listing", await file(await listing("Hidden Seller", 0, inactive), "photo", { owner: inactive })],
  ]) {
    const refused = await get(`/api/public/marketplace/photos/${hidden}`);
    assert.equal(refused.status, 404, what);
    assert.equal(refused.headers.get("cross-origin-resource-policy"), "same-site", `${what}: errors stay same-site`);
    assert.notEqual(refused.headers.get("cache-control"), "public, max-age=86400, stale-while-revalidate=604800", `${what}: refused photos stay uncached as public`);
  }
});

test("60 listings a page", async () => {
  await database.db.query("delete from marketplace_listings");
  for (let i = 0; i < 61; i++) await listing(`Horse ${i}`, i);
  const one = await list();
  assert.deepEqual([one.data.listings.length, one.data.more], [60, true]);
  const two = await list("?page=1");
  assert.deepEqual([two.data.listings.map((l) => l.name), two.data.more], [["Horse 60"], false]);
  for (const bad of ["-1", "x", "1.5", "1000"]) assert.equal((await list("?page=" + bad)).status, 400, bad);
});

test("photos lose GPS, names and captions but keep the picture, colours and rotation", () => {
  const turned = withoutMetadata(JPEG, "image/jpeg");
  assert.equal(turned.includes("SECRET"), false);
  for (const part of ["JFIF", "ICC_PROFILE", "table"]) assert.ok(turned.includes(part), part);
  assert.ok(turned.includes(SCAN), "picture data is untouched");
  assert.ok(turned.includes(Buffer.from([0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, 6])), "still rotated");
  assert.equal(withoutMetadata(jpegWith(1), "image/jpeg").includes("Exif"), false, "upright photos need no EXIF at all");
  assert.ok(withoutMetadata(turned, "image/jpeg").equals(turned), "cleaning twice changes nothing");

  const png = withoutMetadata(PNG, "image/png");
  assert.equal(png.includes("SECRET"), false);
  assert.ok(png.includes("pixels") && png.includes("IEND"));

  const webp = withoutMetadata(WEBP, "image/webp");
  assert.equal(webp.includes("SECRET"), false);
  assert.ok(webp.includes("pixel"));
  assert.equal(webp.readUInt32LE(4), webp.length - 8);
  assert.equal(webp[20], 0x10, "only the alpha flag is left");

  for (const type of ["image/jpeg", "image/png", "image/webp", "image/gif"]) assert.equal(withoutMetadata(Buffer.from("not a picture at all"), type), null, type);
});
