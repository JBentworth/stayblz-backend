// External cover photos on stallion import: https image links, credit, and not replacing an owner's upload.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");

const owner = "11111111-1111-4111-8111-111111111111",
  admin = "44444444-4444-4444-8444-444444444444";
const tokens = new Map();
let server, origin, database, db;
const season = new Date().getUTCFullYear();
const picture = "https://upload.wikimedia.org/wikipedia/commons/a/ab/Easy_Jet.jpg";
const picture2 = "https://lazye.example/stallions/easy-jet.png";

before(async () => {
  database = await installDatabase(require("../dist/lib/supabase").supabase);
  db = database.db;
  for (const [id, first, last, role] of [
    [owner, "Olive", "Owner", "member"],
    [admin, "Ada", "Admin", "admin"],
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
  for (const token of tokens.values()) auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(user, path, { body, method } = {}) {
  const response = await fetch(origin + path, {
    method: method ?? (body ? "POST" : "GET"),
    headers: { ...(user ? { Authorization: "Bearer " + tokens.get(user) } : {}), "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, data: await response.json().catch(() => ({})) };
}

const row = (over = {}) => ({
  name: "Easy Jet",
  breed: "quarter_horse",
  foaled: 1979,
  registration: "111111",
  farm: "Lazy E Ranch",
  location: "Guthrie, Oklahoma",
  region: "US-OK",
  fee: 5000,
  sire: "Jet Deck",
  dam: "Lena",
  photo_url: picture,
  photo_credit: "Jane Photographer",
  photo_license_url: "https://creativecommons.org/licenses/by-sa/4.0/",
  photo_page_url: "https://commons.wikimedia.org/wiki/File:Easy_Jet.jpg",
  photo_source: "wikimedia",
  ...over,
});

test("an import photo is an https image and shows on the list, the page and compare", async () => {
  const csv = [
    "name,breed,foaled,registration,farm,location,region,sire,dam,photo_url,photo_credit,photo_license_url,photo_page_url,photo_source",
    `Easy Jet,Quarter Horse,1979,111111,Lazy E Ranch,"Guthrie, Oklahoma",US-OK,Jet Deck,Lena,${picture},Jane Photographer,https://creativecommons.org/licenses/by-sa/4.0/,https://commons.wikimedia.org/wiki/File:Easy_Jet.jpg,wikimedia`,
    "No Picture,quarter_horse,1984,222222,Lazy E Ranch,\"Guthrie, Oklahoma\",US-OK,Some Sire,Some Dam,,,,,",
    "Bad Link,quarter_horse,1985,333333,Lazy E Ranch,\"Guthrie, Oklahoma\",US-OK,Some Sire,Some Dam,http://lazye.example/a.jpg,,,,farm",
    "Competitive Edge,quarter_horse,1986,444444,Lazy E Ranch,\"Guthrie, Oklahoma\",US-OK,Some Sire,Some Dam,https://images.squarespace-cdn.com/content/v1/abc/Competitive+Edge,,,,farm",
    "Bad Source,quarter_horse,1987,555555,Lazy E Ranch,\"Guthrie, Oklahoma\",US-OK,Some Sire,Some Dam," + picture + ",,,,web",
  ].join("\n");
  const imported = await call(admin, "/api/stallions/import", { body: { attestPublic: true, csv, source: "Lazy E roster" } });
  assert.equal(imported.status, 200, JSON.stringify(imported.data));
  assert.equal(imported.data.created, 3, JSON.stringify(imported.data.results));
  assert.equal(imported.data.errors, 2);
  assert.ok(imported.data.results.some((item) => /https:\/\//.test(item.message)));
  assert.ok(imported.data.results.some((item) => /wikimedia or farm/.test(item.message)));

  const listed = await call(null, "/api/public/stallions?q=Easy%20Jet");
  const card = listed.data.stallions.find((s) => s.name === "Easy Jet");
  assert.deepEqual(card.photo, {
    url: picture,
    credit: "Jane Photographer",
    licenseUrl: "https://creativecommons.org/licenses/by-sa/4.0/",
    pageUrl: "https://commons.wikimedia.org/wiki/File:Easy_Jet.jpg",
    source: "wikimedia",
  });
  assert.equal(card.photoUrl, picture);
  const cdn = (await call(null, "/api/public/stallions?q=Competitive%20Edge")).data.stallions[0];
  assert.equal(cdn.photo.source, "farm");
  assert.match(cdn.photo.url, /^https:\/\/images\.squarespace-cdn\.com\/.*Competitive(\+|%20|%2B)Edge$/);
  const plain = listed.data.stallions.find((s) => s.name === "No Picture") ?? (await call(null, "/api/public/stallions?q=No%20Picture")).data.stallions[0];
  assert.equal(plain.photo, null);
  assert.equal(plain.photoUrl, null);

  const detail = await call(null, `/api/public/stallions/${card.id}`);
  assert.deepEqual(detail.data.stallion.photo, card.photo);
  const compared = await call(null, `/api/public/stallions/compare?ids=${card.id},${plain.id}`);
  assert.deepEqual(compared.data.stallions.map((s) => s.photo), [card.photo, null]);
});

test("a blank photo cell leaves the picture, a new link updates an unclaimed listing, and a claim blocks both", async () => {
  const current = await call(null, "/api/public/stallions?q=Easy%20Jet");
  const id = current.data.stallions[0].id;
  let again = await call(admin, "/api/stallions/import", {
    body: { attestPublic: true, rows: [row({ photo_url: "", photo_credit: "", photo_license_url: "", photo_page_url: "", photo_source: "" })], source: "Lazy E roster" },
  });
  assert.equal(again.status, 200, JSON.stringify(again.data));
  assert.equal(again.data.updated, 1);
  let page = await call(null, `/api/public/stallions/${id}`);
  assert.equal(page.data.stallion.photo.url, picture);

  again = await call(admin, "/api/stallions/import", {
    body: {
      attestPublic: true,
      rows: [row({ photo_url: picture2, photo_credit: "Lazy E", photo_license_url: "", photo_page_url: "https://lazye.example/easy-jet", photo_source: "farm" })],
      source: "Lazy E roster",
    },
  });
  assert.equal(again.status, 200, JSON.stringify(again.data));
  page = await call(null, `/api/public/stallions/${id}`);
  assert.deepEqual(page.data.stallion.photo, {
    url: picture2,
    credit: "Lazy E",
    licenseUrl: null,
    pageUrl: "https://lazye.example/easy-jet",
    source: "farm",
  });

  const filed = await call(owner, `/api/stallions/${id}/claim`, {
    body: { confirm: true, contactName: "Olive Owner", roleAtFarm: "Owner", phone: "405-555-0199", evidence: "I own Lazy E Ranch." },
  });
  assert.equal(filed.status, 201, JSON.stringify(filed.data));
  const approved = await call(admin, `/api/stallions/claims/${filed.data.claim.id}/decide`, { body: { decision: "approve" } });
  assert.equal(approved.status, 200, JSON.stringify(approved.data));
  const fileId = randomUUID();
  await db.query(
    "insert into stallion_files (id, stallion_id, owner_id, kind, storage_key, content_type, size_bytes, width, height) values ($1,$2,$3,'photo',$4,'image/jpeg',1000,800,600)",
    [fileId, id, owner, `stallions/${owner}/${fileId}.jpg`],
  );
  page = await call(null, `/api/public/stallions/${id}`);
  assert.equal(page.data.stallion.photo, null, "the owner's file is the cover, not the external link");
  assert.match(page.data.stallion.cover.id, /[0-9a-f-]{36}/);

  again = await call(admin, "/api/stallions/import", {
    body: { attestPublic: true, rows: [row({ photo_url: picture, photo_source: "wikimedia", photo_credit: "Someone else" })], source: "Lazy E roster" },
  });
  assert.equal(again.data.skippedClaimed, 1);
  const stored = await db.query("select photo_url, photo_credit from stallions where id = $1", [id]);
  assert.equal(stored.rows[0].photo_url, picture2);
  assert.equal(stored.rows[0].photo_credit, "Lazy E");
  const guardedRows = await db.query("select public.stallion_apply_import_photos($1::jsonb) as applied", [
    JSON.stringify([{ row: 1, stallionId: id, url: picture, credit: "New", licenseUrl: "", pageUrl: "", source: "wikimedia", allow: true }]),
  ]);
  const applied = typeof guardedRows.rows[0].applied === "string" ? JSON.parse(guardedRows.rows[0].applied) : guardedRows.rows[0].applied;
  assert.equal(applied[0].result, "owner_photo");
  const still = await db.query("select photo_url from stallions where id = $1", [id]);
  assert.equal(still.rows[0].photo_url, picture2);
});

test("an admin can set or clear the photo on an unclaimed listing; the owner of a claimed one cannot", async () => {
  const created = await call(admin, "/api/stallions/unclaimed", {
    body: {
      name: "Public Hero",
      breed: "quarter_horse",
      foaled: 2016,
      registration: "QH-100",
      farm: "Open Meadows",
      location: "Guthrie, Oklahoma",
      region: "US-OK",
      seasonYear: season,
      methods: ["cooled"],
      pedigree: { s: "Easy Jet", d: "Public Dam" },
      attestPublic: true,
      publish: true,
      photoUrl: picture,
      photoCredit: "Commons",
      photoSource: "wikimedia",
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  assert.equal(created.data.stallion.photo.source, "wikimedia");
  assert.equal(created.data.stallion.photo.credit, "Commons");
  const id = created.data.stallion.id;
  const bad = await call(admin, `/api/stallions/${id}`, {
    method: "PATCH",
    body: {
      name: "Public Hero", breed: "quarter_horse", foaled: 2016, registration: "QH-100", farm: "Open Meadows",
      location: "Guthrie, Oklahoma", region: "US-OK", seasonYear: season, methods: ["cooled"],
      pedigree: { s: "Easy Jet", d: "Public Dam" }, attestPublic: true, photoUrl: "http://example.com/a.jpg", photoSource: "farm",
    },
  });
  assert.equal(bad.status, 400);
  const edited = await call(admin, `/api/stallions/${id}`, {
    method: "PATCH",
    body: {
      name: "Public Hero", breed: "quarter_horse", foaled: 2016, registration: "QH-100", farm: "Open Meadows",
      location: "Guthrie, Oklahoma", region: "US-OK", seasonYear: season, methods: ["cooled"],
      pedigree: { s: "Easy Jet", d: "Public Dam" }, attestPublic: true,
      photoUrl: picture2, photoCredit: "Farm office", photoLicenseUrl: "", photoPageUrl: "https://openmeadows.example/hero", photoSource: "farm",
    },
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.data));
  assert.equal(edited.data.stallion.photo.url, picture2);
  assert.equal(edited.data.stallion.photo.licenseUrl, null);
  assert.equal(edited.data.stallion.photo.source, "farm");
  const cleared = await call(admin, `/api/stallions/${id}`, {
    method: "PATCH",
    body: {
      name: "Public Hero", breed: "quarter_horse", foaled: 2016, registration: "QH-100", farm: "Open Meadows",
      location: "Guthrie, Oklahoma", region: "US-OK", seasonYear: season, methods: ["cooled"],
      pedigree: { s: "Easy Jet", d: "Public Dam" }, attestPublic: true, photoUrl: "",
    },
  });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.data));
  assert.equal(cleared.data.stallion.photo, null);

  const owned = await call(owner, "/api/stallions", {
    body: {
      name: "Homebred", breed: "thoroughbred", foaled: 2018, farm: "Olive Farm", location: "Lexington, Kentucky",
      region: "US-KY", seasonYear: season, methods: ["live_cover"], pedigree: { s: "Home Sire", d: "Home Dam" },
      confirm: true, publish: true, photoUrl: picture, photoSource: "farm",
    },
  });
  assert.equal(owned.status, 201, JSON.stringify(owned.data));
  assert.equal(owned.data.stallion.photo, null, "a member listing ignores an import photo");
});

test("import keeps a rehosted photo and stores the 4-generation pedigree and roster details", async () => {
  const hosted = "https://sxeienenawvnysnrtgyd.supabase.co/storage/v1/object/public/stallion-photos/barue.jpg";
  const created = await call(admin, "/api/stallions/import", {
    body: {
      attestPublic: true,
      source: "Farm stallion rosters (public)",
      rows: [row({
        name: "Barue",
        farm: "Roster Test Farm",
        registration: "QH-BARUE",
        photo_url: hosted,
        photo_source: "farm",
        dam_sire_sire: "Wrong Horse",
        pedigree_json: JSON.stringify({ s: "PYC Paint Your Wagon", d: "First Prize Leesa", dss: "Streakin la Jolla", dds: "Dash for Cash", ssss: "First Down Dash" }),
        earnings: 52607,
        highlights: "G3 Easy Jet S.",
        best_speed_figure: "AQHA SI 90 (farm page)",
        race_record_source_url: "https://lazyeranch.com/stallions-listing/barue/",
        pedigree_source_url: "https://www.allbreedpedigree.com/barue",
        record_as_of: "2026-12-11",
        progeny_stakes_winners: 8,
        progeny_note: "Sire of stakes winners",
        video_urls: "https://vimeo.com/1060255344|https://vimeo.com/866588526",
        brochure_url: "https://lazyeranch.com/brochure.pdf",
        genetics_note: "No panel posted",
        farm_facebook: "http://facebook.com/lazyeranch",
        farm_instagram: "https://www.instagram.com/lazyeranch",
      })],
    },
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  assert.equal(created.data.created + created.data.createdAssigned, 1, JSON.stringify(created.data));
  const id = created.data.results[0].stallionId;
  let page = await call(null, `/api/public/stallions/${id}`);
  const stallion = page.data.stallion;
  assert.equal(stallion.photo.url, hosted);
  assert.equal(stallion.pedigree.dss, "Streakin la Jolla");
  assert.equal(stallion.pedigree.dds, "Dash for Cash");
  assert.equal(stallion.pedigree.ssss, "First Down Dash");
  assert.equal(stallion.speedFigure, "AQHA SI 90 (farm page)");
  assert.equal(stallion.raceRecord.earnings, 5260700);
  assert.deepEqual(stallion.videoUrls, ["https://vimeo.com/1060255344", "https://vimeo.com/866588526"]);
  assert.equal(stallion.brochureUrl, "https://lazyeranch.com/brochure.pdf");
  assert.equal(stallion.progenyStakesWinners, 8);
  assert.equal(stallion.recordAsOf, "2026-12-11");
  assert.equal(stallion.farmContact.facebook, "https://facebook.com/lazyeranch");
  assert.equal(stallion.farmContact.instagram, "https://www.instagram.com/lazyeranch");

  const again = await call(admin, "/api/stallions/import", {
    body: {
      attestPublic: true,
      source: "Farm stallion rosters (public)",
      rows: [row({ name: "Barue", farm: "Roster Test Farm", registration: "QH-BARUE", photo_url: picture, photo_credit: "Should not replace" })],
    },
  });
  assert.equal(again.status, 200, JSON.stringify(again.data));
  page = await call(null, `/api/public/stallions/${id}`);
  assert.equal(page.data.stallion.photo.url, hosted);
  assert.equal(page.data.stallion.photo.credit, "Jane Photographer");
});
