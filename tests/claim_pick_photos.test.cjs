// Verified exact-horse photos for Claim Game picks and public horse profiles.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { installDatabase } = require("./support/pgrest.cjs");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";

const { supabase } = require("../dist/lib/supabase");
const photos = require("../dist/lib/horseVerifiedPhoto");
const picks = require("../dist/lib/claimPicks");
const enrich = require("../dist/lib/claimPickPhotoEnrich");

const ownerId = "a1111111-1111-4111-8111-111111111111";
let database, db;

const ABR_HTML = `<!DOCTYPE html>
<html>
<head>
  <meta property="og:title" content="Classic Legacy" />
  <meta property="og:image" content="https://static.americasbestracing.net/s3fs-public/styles/large_thumbnail_16_9/public/horse/classic_legacy2_NYRA.jpg" />
  <title>Classic Legacy | America's Best Racing</title>
</head>
<body>
  <div class="caption-credit">Adam Coglianese/NYRA</div>
  <h1>Classic Legacy</h1>
  <h4 class="subtext">Bay Colt / February 4th, 2020 in KY / by Into Mischief out of Distorted Legacy</h4>
</body>
</html>`;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id, email) values ($1, $2)", [ownerId, "photo-owner@example.test"]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [
    ownerId,
    "photo-owner@example.test",
    "Pat",
    "Owner",
  ]);
});

after(async () => {
  if (database) await database.close();
});

function pickEntry(fields) {
  return {
    horseKey: fields.horseName,
    horseName: fields.horseName,
    sire: fields.sire || "Into Mischief",
    dam: fields.dam || "Distorted Legacy",
    damSire: "Distorted Humor",
    sex: "colt",
    age: 4,
    trackName: "Oaklawn",
    trackSlug: "oaklawn",
    raceNumber: 8,
    raceDate: "2026-12-26",
    postTime: "4:00 PM MT",
    claimingPrice: 20000,
    purse: 80000,
    raceConditions: "$20,000 Claiming",
    isOptionalClaiming: false,
    optionalClaimingNote: null,
    reEntered: false,
    reEnteredNote: null,
    notChecked: [],
    watchlistItem: null,
    claimingLabel: "CLAIM FOR $20,000",
    summaryNotes: null,
    crossNotes: null,
    scoutAgentName: null,
    scoutBriefId: null,
    reportId: null,
    reviewStatus: null,
    equibaseUrl: null,
    source: "formfav",
    id: fields.horseName,
    pedigree: null,
    postTimeLocal: "5:00 PM",
    optionalClaimNote: null,
    salesChecked: false,
    vetChecked: false,
    status: null,
    managerNotes: null,
    blackTypeNotes: null,
    sireBookNotes: null,
    riskNotes: null,
    trainer: "Test Trainer",
    jockey: "Test Jockey",
    stayblzProfileUrl: null,
    formfavCode: "gallops",
    valueEntryId: null,
    publishedBriefId: null,
    scoutBrief: null,
    value: null,
    verifiedPhoto: fields.verifiedPhoto,
  };
}

test("ABR profile HTML needs the exact horse name and sire/dam", () => {
  const profile = photos.parseAbrHorseProfile(ABR_HTML, "https://www.americasbestracing.net/horses/classic-legacy");
  assert.equal(profile.name, "Classic Legacy");
  assert.equal(profile.sire, "Into Mischief");
  assert.equal(profile.dam, "Distorted Legacy");
  assert.equal(profile.credit, "Adam Coglianese/NYRA");
  assert.match(profile.imageUrl, /^https:\/\/static\.americasbestracing\.net\//);
  assert.equal(
    photos.abrProfileMatches(profile, { horseName: "Classic Legacy", sire: "Into Mischief", dam: "Distorted Legacy" }),
    true,
  );
  assert.equal(
    photos.abrProfileMatches(profile, { horseName: "Classic Legacy", sire: "Tapit", dam: "Distorted Legacy" }),
    false,
  );
  assert.equal(
    photos.abrProfileMatches(profile, { horseName: "Art Collector", sire: "Into Mischief", dam: "Distorted Legacy" }),
    false,
  );
  const apostrophe = photos.parseAbrHorseProfile(
    `<html><body><h1>Bolt D&#039;Oro Kid</h1><h4 class="subtext">Bay Colt / by Bolt D&#039;Oro out of Dam&#039;s Name</h4><div class="caption-credit">NYRA</div><meta property="og:image" content="https://static.americasbestracing.net/s3fs-public/horse/bolt.jpg" /></body></html>`,
    "https://www.americasbestracing.net/horses/bolt-doro-kid",
  );
  assert.equal(apostrophe.name, "Bolt D'Oro Kid");
  assert.equal(apostrophe.sire, "Bolt D'Oro");
  assert.equal(apostrophe.dam, "Dam's Name");
});

test("generic, Getty, AP, wire, stock, and watermarked URLs are rejected", () => {
  assert.equal(photos.verifiedPhotoRejected("https://media.gettyimages.com/photos/classic-legacy.jpg", "Getty Images"), true);
  assert.equal(photos.verifiedPhotoRejected("https://cdn.example.test/ap/classic-legacy.jpg", "AP Photo"), true);
  assert.equal(photos.verifiedPhotoRejected("https://cdn.example.test/reuters/classic-legacy.jpg", "Reuters"), true);
  assert.equal(photos.verifiedPhotoRejected("https://cdn.example.test/horse.jpg", "Stock photo"), true);
  assert.equal(photos.verifiedPhotoRejected("https://cdn.example.test/classic-legacy.jpg", "NYRA watermark"), true);
  assert.equal(
    photos.verifiedPhotoRejected(
      "https://static.americasbestracing.net/s3fs-public/horse/classic_legacy_NYRA.jpg",
      "Adam Coglianese/NYRA",
    ),
    false,
  );
});

test("bulk lookup returns a verified stored photo and skips blocked rows", async () => {
  await db.query(
    `insert into horse_verified_photos
      (canonical_name, horse_name, sire, dam, formfav_key, image_url, credit, source_url, source_type, verified_match, verified_by)
     values
      ('classic legacy', 'Classic Legacy', 'Into Mischief', 'Distorted Legacy', 'gallops|classic legacy',
       'https://static.americasbestracing.net/s3fs-public/horse/classic_legacy_NYRA.jpg',
       'Adam Coglianese/NYRA', 'https://www.americasbestracing.net/horses/classic-legacy', 'abr', true, 'test'),
      ('getty horse', 'Getty Horse', 'Sire', 'Dam', 'gallops|getty horse',
       'https://media.gettyimages.com/photos/getty-horse.jpg',
       'Getty Images', 'https://www.gettyimages.com/detail/1', 'wikimedia', true, 'test')`,
  );
  const found = await photos.bulkLoadStoredHorsePhotos([
    { horseName: "Classic Legacy", sire: "Into Mischief", dam: "Distorted Legacy", formfavCode: "gallops" },
    { horseName: "Getty Horse", sire: "Sire", dam: "Dam", formfavCode: "gallops" },
    { horseName: "Unknown Horse", sire: "Sire", dam: "Dam", formfavCode: "gallops" },
  ]);
  const classic = found.get("classic legacy");
  assert.equal(classic.url, "https://static.americasbestracing.net/s3fs-public/horse/classic_legacy_NYRA.jpg");
  assert.equal(classic.credit, "Adam Coglianese/NYRA");
  assert.equal(classic.sourceType, "abr");
  assert.equal(classic.verifiedMatch, true);
  assert.equal(found.has("getty horse"), false);
  assert.equal(found.has("unknown horse"), false);
});

test("owner covers match formfav_key or exact name plus pedigree, and stay hidden when private", async () => {
  const publicHorse = (
    await db.query(
      `insert into owner_horses (owner_id, name, sire, dam, visibility, formfav_key, formfav_code, formfav_name, formfav_linked_at)
       values ($1, 'Owner Star', 'Star Sire', 'Star Dam', 'members', 'gallops|owner star', 'gallops', 'Owner Star', now())
       returning id`,
      [ownerId],
    )
  ).rows[0];
  const privateHorse = (
    await db.query(
      `insert into owner_horses (owner_id, name, sire, dam, visibility)
       values ($1, 'Hidden Star', 'Star Sire', 'Star Dam', 'private')
       returning id`,
      [ownerId],
    )
  ).rows[0];
  const publicImage = (
    await db.query(
      `insert into owner_horse_images (horse_id, owner_id, path, content_type, size_bytes, kind)
       values ($1, $2, 'stayblz/community/horses/owner-star.jpg', 'image/jpeg', 1200, 'photo')
       returning id`,
      [publicHorse.id, ownerId],
    )
  ).rows[0];
  const privateImage = (
    await db.query(
      `insert into owner_horse_images (horse_id, owner_id, path, content_type, size_bytes, kind)
       values ($1, $2, 'stayblz/community/horses/hidden-star.jpg', 'image/jpeg', 1200, 'photo')
       returning id`,
      [privateHorse.id, ownerId],
    )
  ).rows[0];
  await db.query("update owner_horses set cover_image_id=$2 where id=$1", [publicHorse.id, publicImage.id]);
  await db.query("update owner_horses set cover_image_id=$2 where id=$1", [privateHorse.id, privateImage.id]);

  const found = await photos.bulkLoadStoredHorsePhotos([
    { horseName: "Owner Star", sire: "Star Sire", dam: "Star Dam", formfavCode: "gallops" },
    { horseName: "Hidden Star", sire: "Star Sire", dam: "Star Dam", formfavCode: "gallops" },
    { horseName: "Owner Star", sire: "Other Sire", dam: "Star Dam", formfavCode: "harness" },
  ]);
  assert.match(found.get("owner star").url, new RegExp(`/api/public/horses/${publicHorse.id}/photo$`));
  assert.equal(found.get("owner star").sourceType, "owner");
  assert.equal(found.has("hidden star"), false);
});

test("auction hip photos need a registered name and matching sire and dam", async () => {
  await db.query(
    `insert into auction_hip_index
      (house, sale_code, sale_name, hip, sire, dam, sire_key, dam_key, registered_name, name_key, page_image_url, catalog_url)
     values
      ('fasig', '2024', 'Sale', '12', 'Hip Sire', 'Hip Dam', 'hip sire', 'hip dam', 'Catalog Star', 'catalog star',
       'https://www.fasigtipton.com/photos/catalog-star.jpg', 'https://www.fasigtipton.com/catalog/12'),
      ('fasig', '2024', 'Sale', '13', 'Hip Sire', 'Hip Dam', 'hip sire', 'hip dam', 'Wrong Pedigree', 'wrong pedigree',
       'https://www.fasigtipton.com/photos/wrong-pedigree.jpg', 'https://www.fasigtipton.com/catalog/13'),
      ('fasig', '2024', 'Sale', '14', 'Hip Sire', 'Hip Dam', 'hip sire', 'hip dam', '', '',
       'https://www.fasigtipton.com/catalog/page-scan-14.pdf', 'https://www.fasigtipton.com/catalog/14')`,
  );
  const found = await photos.bulkLoadStoredHorsePhotos([
    { horseName: "Catalog Star", sire: "Hip Sire", dam: "Hip Dam", formfavCode: "gallops" },
    { horseName: "Wrong Pedigree", sire: "Other Sire", dam: "Hip Dam", formfavCode: "gallops" },
    { horseName: "Hip Sire", sire: "Hip Sire", dam: "Hip Dam", formfavCode: "gallops" },
  ]);
  assert.equal(found.get("catalog star").url, "https://www.fasigtipton.com/photos/catalog-star.jpg");
  assert.equal(found.get("catalog star").sourceType, "auction");
  assert.equal(found.has("wrong pedigree"), false);
  assert.equal(found.has("hip sire"), false);
});

test("missing horse_verified_photos table is a graceful fallback", async () => {
  await db.exec("drop table if exists public.horse_verified_photos");
  const found = await photos.bulkLoadStoredHorsePhotos([
    { horseName: "Classic Legacy", sire: "Into Mischief", dam: "Distorted Legacy", formfavCode: "gallops" },
    { horseName: "Catalog Star", sire: "Hip Sire", dam: "Hip Dam", formfavCode: "gallops" },
  ]);
  assert.equal(found.has("classic legacy"), false);
  assert.equal(found.get("catalog star").sourceType, "auction");
  const saved = await photos.persistVerifiedHorsePhoto({
    horseName: "Classic Legacy",
    sire: "Into Mischief",
    dam: "Distorted Legacy",
    imageUrl: "https://static.americasbestracing.net/s3fs-public/horse/classic_legacy_NYRA.jpg",
    credit: "Adam Coglianese/NYRA",
    sourceUrl: "https://www.americasbestracing.net/horses/classic-legacy",
    sourceType: "abr",
  });
  assert.equal(saved, false);
  await db.exec(fs.readFileSync("migrations/202612300009_horse_verified_photos.sql", "utf8"));
});

test("Claim Game pick serialization includes photo or null", () => {
  const withPhoto = picks.buildClaimPick(
    pickEntry({
      horseName: "Classic Legacy",
      verifiedPhoto: {
        url: "https://static.americasbestracing.net/s3fs-public/horse/classic_legacy_NYRA.jpg",
        credit: "Adam Coglianese/NYRA",
        sourceUrl: "https://www.americasbestracing.net/horses/classic-legacy",
        sourceType: "abr",
        verifiedMatch: true,
      },
    }),
    [],
    1,
  );
  assert.deepEqual(withPhoto.photo, {
    url: "https://static.americasbestracing.net/s3fs-public/horse/classic_legacy_NYRA.jpg",
    credit: "Adam Coglianese/NYRA",
    sourceUrl: "https://www.americasbestracing.net/horses/classic-legacy",
    sourceType: "abr",
    verifiedMatch: true,
  });
  const blocked = picks.buildClaimPick(
    pickEntry({
      horseName: "Getty Horse",
      verifiedPhoto: {
        url: "https://media.gettyimages.com/photos/getty-horse.jpg",
        credit: "Getty Images",
        sourceUrl: "https://www.gettyimages.com/detail/1",
        sourceType: "wikimedia",
        verifiedMatch: true,
      },
    }),
    [],
    2,
  );
  assert.equal(blocked.photo, null);
  const missing = picks.buildClaimPick(pickEntry({ horseName: "No Photo" }), [], 3);
  assert.equal(missing.photo, null);
});

test("background enricher stays off during tests unless a fetch override is set", async () => {
  enrich.resetClaimPickPhotoEnrichment();
  const stored = await enrich.enrichClaimPickPhotos([
    { horseName: "Classic Legacy", sire: "Into Mischief", dam: "Distorted Legacy", formfavCode: "gallops", rank: 1 },
  ]);
  assert.equal(stored, 0);
});
