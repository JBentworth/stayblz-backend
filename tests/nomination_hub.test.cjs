const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FEATURE_NOMINATIONS_CALENDAR = "on";
process.env.FEATURE_NOMINATIONS_HUB = "on";

const { installDatabase } = require("./support/pgrest.cjs");
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { nominationsHubOn } = require("../dist/lib/features");
const hub = require("../dist/lib/nominationHub");

const owner = "a1111111-1111-4111-8111-111111111111";
let server;
let origin;
let token;
let db;

before(async () => {
  const database = await installDatabase(supabase);
  db = database.db;
  await database.db.query("insert into auth.users(id, email) values ($1, $2)", [owner, "owner@example.test"]);
  await database.db.query("select public.ensure_account($1)", [owner]);
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  token = auth.createSession({ id: owner, username: "owner@example.test", displayName: "Owner", role: "member", email: "owner@example.test" });
});

after(() => {
  auth.destroySession(token);
  return new Promise((resolve) => server.close(resolve));
});

async function get(path) {
  const response = await fetch(origin + path, { headers: { Authorization: "Bearer " + token } });
  const body = await response.json();
  return { status: response.status, body };
}

test("the hub flag is exact, and a track page lists only links read from the track", async () => {
  assert.equal(nominationsHubOn(), true);
  process.env.FEATURE_NOMINATIONS_HUB = "ON";
  assert.equal(nominationsHubOn(), false);
  process.env.FEATURE_NOMINATIONS_HUB = "on";

  const list = await get("/api/nominations/tracks?q=churchill");
  assert.equal(list.status, 200, JSON.stringify(list.body));
  assert.equal(list.body.tracks.length, 1);
  assert.equal(list.body.tracks[0].id, "churchill-downs");
  assert.equal(list.body.tracks[0].city, "Louisville");
  assert.equal(list.body.tracks[0].state, "KY");
  assert.match(list.body.tracks[0].sources.city, /^https:\/\/en\.wikipedia\.org\//);
  assert.equal(list.body.tracks[0].photo.takedown, false);
  assert.ok(list.body.tracks[0].photo.url);
  assert.ok(list.body.tracks[0].photo.credit);
  assert.match(list.body.tracks[0].photo.licence, /^(CC BY|CC BY-SA|CC0|Public domain)/);
  assert.match(list.body.tracks[0].photo.creditUrl, /^https:\/\/commons\.wikimedia\.org\//);
  assert.equal(list.body.tracks[0].photo.credit, "Jarrett Campbell from Cary, NC, USA");
  assert.match(list.body.tracks[0].photo.url, /Special:FilePath\/Horse_race,_Churchill_Downs_2008-04-18\.jpg\?width=960$/);
  assert.equal(list.body.tracks[0].lastVerified, "2026-12-16");
  assert.deepEqual(list.body.tracks[0].nextRaceDays, []);
  assert.equal(JSON.stringify(list.body).includes("odds"), false);

  const detail = await get("/api/nominations/tracks/churchill-downs");
  assert.equal(detail.status, 200, JSON.stringify(detail.body));
  assert.equal(detail.body.track.website, "https://www.churchilldowns.com/");
  assert.equal(detail.body.track.horsemen, "https://www.churchilldowns.com/horsemen/");
  assert.match(detail.body.track.conditionBook, /^https:\/\/www\.churchilldowns\.com\//);
  assert.equal(detail.body.track.stallApplication, null);
  assert.match(detail.body.track.association, /^https:\/\/nationalhbpa\.com\/kentucky-hbpa\/?$/);
  assert.equal(detail.body.track.phone, "+15026364400");
  const churchillOffice = detail.body.track.contacts.find((row) => row.role === "Main office");
  assert.equal(churchillOffice.phone, "502.636.4400");
  assert.match(churchillOffice.address, /700 Central Ave/);
  assert.match(churchillOffice.sourceUrl, /^https:\/\/www\.churchilldowns\.com\//);
  assert.equal(JSON.stringify(detail.body.track.contacts).includes("null"), false);
  assert.equal(detail.body.track.city, "Louisville");

  const quiet = await get("/api/nominations/tracks/los-alamitos");
  assert.equal(quiet.body.track.website, "https://www.losalamitos.com/");
  assert.equal(quiet.body.track.horsemen, null);
  assert.equal(quiet.body.track.phone, null);
  assert.equal(quiet.body.track.city, "Cypress");
  assert.equal(quiet.body.track.state, "CA");
  assert.equal(quiet.body.track.association, null);

  const laurelDetail = await get("/api/nominations/tracks/laurel-park-race-track");
  const bookkeeper = laurelDetail.body.track.contacts.find((row) => row.role === "Horsemen's bookkeeper");
  assert.equal(bookkeeper.name, "Kathryn Size");
  assert.equal(bookkeeper.email, "ksize@marylandracing.com");
  assert.match(bookkeeper.sourceUrl, /^https:\/\/laurelpark\.com\//);

  const laurel = await get("/api/nominations/tracks?q=laurel");
  assert.equal(laurel.body.tracks[0].name, "Laurel Park");
  assert.match(laurel.body.tracks[0].sources.city, /^https:\/\/en\.wikipedia\.org\//);
  const delaware = await get("/api/nominations/tracks/delaware-park-casino");
  assert.equal(delaware.body.track.name, "Delaware Park");

  assert.equal((await get("/api/nominations/tracks/not-a-track")).status, 404);
  const state = await get("/api/nominations/tracks?q=ky");
  assert.ok(state.body.tracks.some((row) => row.id === "churchill-downs"));
  const city = await get("/api/nominations/tracks?q=aurora");
  assert.ok(city.body.tracks.some((row) => row.id === "arapahoe-park"));

  const days = hub.nextRaceDays(
    hub.hubTracks.find((row) => row.id === "churchill-downs"),
    [{ date: "2026-12-20", name: "Churchill Downs", slug: "churchill-downs", country: "us", code: "gallops" }],
  );
  assert.deepEqual(days, [{ date: "2026-12-20", name: "Churchill Downs", slug: "churchill-downs", country: "us", code: "gallops" }]);

  const linked = hub.hubTracks.filter((row) => row.horsemen || row.conditionBook || row.stakes || row.racingOffice || row.association || row.bookkeeper || row.phone);
  assert.ok(linked.length >= 9);
  assert.equal(hub.hubTracks.length, 62);
  const addedOn = new Set([
    "ruidoso-downs", "sweetwater-downs", "weber-downs", "wyoming-downs", "zia-park",
    "gillespie-county-fair", "grants-pass", "nd-horse-park", "pocatello-downs", "sandys-racing", "sunray-park", "thunder-plains",
  ]);
  for (const row of hub.hubTracks) {
    assert.equal(row.lastVerified, addedOn.has(row.id) ? "2026-12-17" : "2026-12-16");
    if (!row.photo) continue;
    assert.equal(row.photo.takedown, false);
    if (row.photo.type === "social_embed") {
      assert.equal(row.photo.platform, "x");
      assert.match(row.photo.postUrl, /^https:\/\/(x\.com|twitter\.com)\//);
      assert.match(row.photo.handle, /^[A-Za-z0-9_]+$/);
      assert.match(row.photo.credit, /^Photo: @/);
      continue;
    }
    assert.match(row.photo.url, /^https:\/\//);
    assert.equal(typeof row.photo.credit, "string");
    assert.ok(row.photo.credit.length > 1);
    const official = row.photo.licence.startsWith("Courtesy of ");
    if (official) {
      assert.match(row.photo.creditUrl, /^https:\/\//);
    } else {
      assert.match(row.photo.licence, /^(CC BY|CC BY-SA|CC0|Public domain)/);
      assert.match(row.photo.creditUrl, /^https:\/\/(commons\.wikimedia\.org|www\.flickr\.com)\//);
    }
    if (row.photo.url.includes("commons.wikimedia.org")) {
      assert.match(row.photo.url, /[?&]width=960$/);
    }
  }
  for (const row of hub.hubTracks) {
    assert.ok(Array.isArray(row.contacts));
    for (const contact of row.contacts) {
      assert.equal(typeof contact.role, "string");
      assert.ok(contact.role.length > 1);
      assert.match(contact.sourceUrl, /^https:\/\//);
      assert.ok(contact.phone || contact.email || contact.address);
      assert.equal(JSON.stringify(contact).includes("null"), false);
    }
  }

  const all = await get("/api/nominations/tracks");
  assert.equal(all.body.tracks.length, 62);
  for (const id of addedOn) assert.ok(all.body.tracks.some((row) => row.id === id), id);

  process.env.FEATURE_NOMINATIONS_HUB = "off";
  const hidden = await get("/api/nominations/tracks/churchill-downs");
  assert.equal(hidden.status, 404);
  assert.equal(hidden.body.error, "Route not found.");
  process.env.FEATURE_NOMINATIONS_HUB = "on";
});

test("official-site photos are served from this API, and removed photos stay null", async () => {
  const removed = ["weber-downs", "zia-park", "belterra-park-gaming-and-entertainment-center", "turf-paradise-race-course"];
  for (const id of removed) {
    const page = await get(`/api/nominations/tracks/${id}`);
    assert.equal(page.status, 200, id);
    assert.equal(page.body.track.photo, null, id);
  }
  const kept = hub.hubTracks.find((row) => row.id === "colonial-downs");
  assert.match(kept.photo.url, /Colonial_Downs/);
  const finger = await get("/api/nominations/tracks/finger-lakes-gaming-and-race-track");
  assert.equal(finger.body.track.photo.url, "/api/nominations/tracks/finger-lakes-gaming-and-race-track/official-photo");
  assert.equal(finger.body.track.photo.credit, "Courtesy of Finger Lakes Gaming and Race Track");
  assert.equal(finger.body.track.photo.licence, "Courtesy of Finger Lakes Gaming and Race Track (official site)");
  assert.equal(finger.body.track.photo.takedown, false);
  const saratoga = await get("/api/nominations/tracks/saratoga");
  assert.equal(saratoga.body.track.photo.url, "/api/nominations/tracks/saratoga/official-photo");
  const tampa = await get("/api/nominations/tracks/tampa-bay-downs");
  assert.equal(tampa.body.track.photo.url, "/api/nominations/tracks/tampa-bay-downs/official-photo");

  const blocked = await get("/api/nominations/tracks/churchill-downs/official-photo");
  assert.equal(blocked.status, 404);

  const { officialPhotoDeps } = require("../dist/lib/officialTrackPhoto");
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  officialPhotoDeps.fetch = async (url) => {
    assert.equal(url, "https://www.fingerlakesgaming.com/wp-content/uploads/2024/10/HorseGroupRace_AS_271177020-scaled.jpeg.webp");
    return {
      ok: true,
      status: 200,
      headers: { get: (name) => (name.toLowerCase() === "content-type" ? "image/webp" : null) },
      arrayBuffer: async () => jpeg.buffer.slice(jpeg.byteOffset, jpeg.byteOffset + jpeg.byteLength),
    };
  };
  const image = await fetch(origin + "/api/nominations/tracks/finger-lakes-gaming-and-race-track/official-photo", {
    headers: { Authorization: "Bearer " + token },
  });
  assert.equal(image.status, 200);
  assert.equal(image.headers.get("content-type"), "image/webp");
  const bytes = Buffer.from(await image.arrayBuffer());
  assert.equal(bytes[0], 0xff);
});

test("the new track pages resolve and list a calendar deadline for that track", async () => {
  const pages = [
    ["ruidoso-downs", "Ruidoso Downs", "2027 Ruidoso Futurity"],
    ["zia-park", "Zia Park", "2027 Zia Futurity"],
    ["sweetwater-downs", "Sweetwater Downs", "2027 QH Derby"],
    ["wyoming-downs", "Wyoming Downs", "2027 QH Futurity"],
    ["weber-downs", "Weber Downs", "2026 Hadley/Giles Futurity"],
  ];
  for (const [id, name, raceName] of pages) {
    const trackId = crypto.randomUUID();
    const raceId = crypto.randomUUID();
    const deadlineId = crypto.randomUUID();
    await db.query(
      "insert into nomination_tracks (id, name, city, state) values ($1, $2, '', '')",
      [trackId, name],
    );
    await db.query(
      "insert into nomination_races (id, name, year, track_id, status, source_kind) values ($1, $2, 2027, $3, 'published', 'official')",
      [raceId, raceName, trackId],
    );
    await db.query(
      `insert into nomination_deadlines (id, race_id, seq, kind, label, due_on, status, verification, source_kind)
       values ($1, $2, 1, 'original_nomination', 'Payment', '2027-03-15', 'published', 'verified', 'official')`,
      [deadlineId, raceId],
    );
    const detail = await get("/api/nominations/tracks/" + id);
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    assert.equal(detail.body.track.id, id);
    assert.equal(detail.body.track.name, name);
    const stake = detail.body.track.upcomingStakes.find((row) => row.name === raceName);
    assert.ok(stake, JSON.stringify(detail.body.track.upcomingStakes));
    assert.equal(stake.deadlines[0].dueOn, "2027-03-15");
    assert.equal(stake.deadlines[0].label, "Payment");
  }
});
