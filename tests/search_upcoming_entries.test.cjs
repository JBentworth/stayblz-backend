// Horse search across stored entries and results, behind FEATURE_SEARCH_UPCOMING_ENTRIES_1223.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
delete process.env.FEATURE_SEARCH_UPCOMING_ENTRIES_1223;
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { setFormFavFetch, clearFormFavReadCache } = require("../dist/lib/formFav");
const { clearUpcomingEntrySearchCache, lastSearchExternalSaveCount, lastSearchFillLookupCount, setUpcomingEntrySearchTestTiming } = require("../dist/lib/searchUpcomingEntries");
const features = require("../dist/lib/features");

const ann = "a1111111-1111-4111-8111-111111111111";
let database, db, server, origin, token;
const formFavCalls = [];

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id, email) values ($1, $2)", [ann, "ann@example.test"]);
  await db.query("update accounts set email='ann@example.test', first_name='Ann', last_name='Archer' where id=$1", [ann]);
  token = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  await seed();
});

after(async () => {
  setFormFavFetch(null);
  setUpcomingEntrySearchTestTiming(null);
  auth.destroySession(token);
  delete process.env.FEATURE_SEARCH_UPCOMING_ENTRIES_1223;
  delete process.env.FORMFAV_API_KEY;
  delete process.env.SEARCH_UPCOMING_ENTRIES_BUDGET_MS;
  if (server) await new Promise((resolve) => server.close(resolve));
  if (database) await database.close();
});

async function call(url, { method = "GET", body, who } = {}) {
  const response = await fetch(origin + url, {
    method,
    headers: {
      ...(who ? { Authorization: "Bearer " + who } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

async function seed() {
  await db.query(
    `insert into entries_ahead_cards (race_date, code, track_slug, country, track_name, races)
     values
     ('2026-12-26', 'gallops', 'oaklawn-park', 'us', 'Oaklawn Park',
      '[{"number":7,"runners":[{"number":7,"name":"Classic Legacy (KY)","trainer":"Cipriano Contreras","barrier":7,"sire":"Into Mischief","dam":"Distorted Legacy","sex":"colt","age":3},{"number":8,"name":"Classic Legacy","trainer":"Cipriano Contreras","barrier":7,"age":0}]}]'::jsonb),
     ('2027-04-10', 'gallops', 'keeneland', 'us', 'Keeneland',
      '[{"number":3,"runners":[{"number":2,"name":"Far Ahead","trainer":"Future Trainer","barrier":2}]}]'::jsonb),
     ('2026-12-20', 'gallops', 'oaklawn-park', 'us', 'Oaklawn Park',
      '[{"number":1,"runners":[{"number":4,"name":"Classic Legacy (KY)","trainer":"Cipriano Contreras","barrier":4}]}]'::jsonb)`,
  );
  const horse = (await db.query(
    "insert into formfav_horses (horse_key, code, horse_name, last_date) values ('gallops|old yearling', 'gallops', 'Old Yearling', '2024-06-01') returning id",
  )).rows[0];
  const race = (await db.query(
    "insert into formfav_races (race_date, code, slug, track, country, race_number, race_name) values ('2024-06-01', 'gallops', 'churchill-downs', 'Churchill Downs', 'us', 5, 'Allowance') returning id",
  )).rows[0];
  await db.query("insert into formfav_starts (race_id, horse_id, position) values ($1, $2, 2)", [race.id, horse.id]);
  await db.query(
    `insert into horse_career_starts (horse_key, horse_name, source, race_date, track_name, track_norm, race_number, trainer, finish_position)
     values ('gallops|old yearling', 'Old Yearling', 'sporting_life', '2024-06-01', 'Churchill Downs', 'churchill-downs', 5, 'Old Trainer', 2)`,
  );
  await db.query(
    `insert into horse_career_starts (horse_key, horse_name, source, race_date, track_name, track_norm, race_number, trainer, finish_position)
     values ('gallops|we got barnyard', 'We Got Barnyard', 'sporting_life', '2023-09-30', 'Churchill Downs', 'churchill-downs', 4, 'Barn Trainer', 5)`,
  );
  const classic = (await db.query(
    "insert into formfav_horses (horse_key, code, horse_name, last_date) values ('gallops|classic legacy form', 'gallops', 'Classic Legacy', '2026-05-24') returning id",
  )).rows[0];
  const classicRace = (await db.query(
    "insert into formfav_races (race_date, code, slug, track, country, race_number, race_name) values ('2026-05-24', 'gallops', 'churchill-downs', 'Churchill Downs', 'us', 8, 'Allowance') returning id",
  )).rows[0];
  await db.query("insert into formfav_starts (race_id, horse_id, position) values ($1, $2, 3)", [classicRace.id, classic.id]);
  await db.query(
    "insert into racing_horses (name, sex, foaled_year, sire, dam) values ('Classic Legacy', 'colt', 2020, 'Into Mischief', 'Distorted Legacy')",
  );
  await db.query(
    "insert into stayblz_horses (horse_key, code, horse_name, name_norm, source) values ('gallops|exact last', 'gallops', 'Exact Last', 'exact last', 'formfav')",
  );
  await db.query(
    "insert into formfav_horses (horse_key, code, horse_name, last_date) values ('gallops|exact last', 'gallops', 'Exact Last', '2023-09-30')",
  );
  await db.query(
    "insert into stayblz_horses (horse_key, code, horse_name, name_norm, source) values ('gallops|keyed last', 'gallops', 'Keyed Last', 'keyed last', 'formfav')",
  );
  await db.query(
    "insert into formfav_horses (horse_key, code, horse_name, last_date) values ('gallops|keyed last', 'gallops', 'Keyed Last', '2024-05-24')",
  );
  await db.query(
    `insert into entries_ahead_cards (race_date, code, track_slug, country, track_name, races)
     values
     ('2026-12-27', 'gallops', 'santa-anita', 'us', 'Santa Anita',
      '[{"number":4,"runners":[{"number":3,"name":"Night Harbour (IRE)","trainer":"Irish Trainer","barrier":3,"sire":"Sea The Stars","dam":"Harbour Light","sex":"filly","age":4}]}]'::jsonb),
     ('2026-12-28', 'harness', 'meadowlands', 'us', 'Meadowlands',
      '[{"number":6,"runners":[{"number":2,"name":"Pace Star","trainer":"Harness Trainer","barrier":2,"sex":"gelding","age":5}]}]'::jsonb),
     ('2026-12-29', 'gallops', 'gulfstream-park', 'us', 'Gulfstream Park',
      '[{"number":8,"runners":[{"number":1,"name":"Southern Cross (AUS)","trainer":"Aussie Trainer","barrier":1,"sex":"horse","age":6},{"number":5,"name":"Entry Only","trainer":"Card Trainer","barrier":5}]}]'::jsonb)`,
  );
  await db.query(
    "insert into racing_horses (name, country, sex, foaled_year, sire, dam, breed) values ('Night Harbour', 'IE', 'filly', 2022, 'Sea The Stars', 'Harbour Light', 'thoroughbred')",
  );
  await db.query(
    `insert into horse_career_starts (horse_key, horse_name, source, race_date, track_name, track_norm, race_number, trainer, finish_position)
     values ('gallops|night harbour', 'Night Harbour', 'sporting_life', '2026-08-14', 'Santa Anita', 'santa-anita', 4, 'Irish Trainer', 2)`,
  );
  await db.query(
    `insert into horse_career_starts (horse_key, horse_name, source, race_date, track_name, track_norm, race_number, trainer, finish_position)
     values ('harness|pace star', 'Pace Star', 'sporting_life', '2026-09-01', 'Meadowlands', 'meadowlands', 6, 'Harness Trainer', 1)`,
  );
}

function mockFormFav() {
  formFavCalls.length = 0;
  process.env.FORMFAV_API_KEY = "test-formfav-key";
  setFormFavFetch(async (url) => {
    const address = String(url);
    formFavCalls.push(address.replace(/([?&]api[_-]?key=)[^&]+/gi, "$1[redacted]"));
    if (address.includes("/stats/runner/search") && address.includes("race_code=gallops")) {
      return new Response(JSON.stringify({
        query: "Missing Exact",
        results: [{ runnerId: 9090, name: "Missing Exact", raceType: "R", country: "USA", totalStarts: 4, lastRaceDate: "2025-01-02", sire: "Sire", dam: "Dam" }],
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (address.includes("/stats/runner/search")) {
      return new Response(JSON.stringify({ query: "Missing Exact", results: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response("{}", { status: 404, headers: { "Content-Type": "application/json" } });
  });
}

test("the upcoming-entry search flag stays off unless FEATURE_SEARCH_UPCOMING_ENTRIES_1223 is exactly on", async () => {
  delete process.env.FEATURE_SEARCH_UPCOMING_ENTRIES_1223;
  assert.equal(features.searchUpcomingEntries1223On(), false);
  assert.equal(features.featureFlags().searchUpcomingEntries1223, false);
  const hidden = await call("/api/search/upcoming-entries?q=classic%20legacy");
  assert.equal(hidden.status, 404);
  process.env.FEATURE_SEARCH_UPCOMING_ENTRIES_1223 = "on";
  assert.equal(features.searchUpcomingEntries1223On(), true);
});

test("q=classic legacy returns one horse with the Oaklawn Dec 26 race 7 entry", async () => {
  process.env.FEATURE_SEARCH_UPCOMING_ENTRIES_1223 = "on";
  const found = await call("/api/search/upcoming-entries?q=classic%20legacy&limit=8");
  assert.equal(found.status, 200, JSON.stringify(found.data));
  assert.equal(Array.isArray(found.data.results), true);
  assert.equal(found.data.results.filter((row) => /classic legacy/i.test(row.horseName)).length, 1);
  const horse = found.data.results.find((row) => /classic legacy/i.test(row.horseName));
  assert.ok(horse, JSON.stringify(found.data));
  assert.equal(horse.horseName, "Classic Legacy (KY)");
  assert.equal(horse.horseKey, "gallops|classic legacy");
  assert.equal(horse.when, "Entered");
  assert.equal(horse.trainer, "Cipriano Contreras");
  assert.equal(horse.sire, "Into Mischief");
  assert.equal(horse.dam, "Distorted Legacy");
  assert.equal(horse.sex, "colt");
  assert.equal(horse.foalYear, 2023);
  assert.equal(horse.age, new Date().getUTCFullYear() - 2023);
  assert.notEqual(horse.age, 0);
  assert.equal(horse.nextEntry.track, "Oaklawn Park");
  assert.equal(horse.nextEntry.raceDate, "2026-12-26");
  assert.equal(horse.nextEntry.raceNumber, 7);
  assert.equal(horse.nextEntry.postPosition, 7);
  assert.equal(horse.lastRace.raceDate, "2026-12-20");
  assert.match(horse.follow.formfavName, /^Classic Legacy( \(KY\))?$/);
  assert.equal(horse.follow.formfavCode, "gallops");
  assert.equal(horse.isFollowed, false);
  const saved = (await db.query("select horse_name, sire, trainer, source from stayblz_horses where horse_key = $1", [horse.horseKey])).rows[0];
  assert.match(saved.horse_name, /^Classic Legacy( \(KY\))?$/);
  assert.equal(saved.sire, "Into Mischief");
  assert.equal(saved.source, "entries_ahead");
});

test("search finds a horse entered far ahead and a horse whose last race was over a year ago", async () => {
  process.env.FEATURE_SEARCH_UPCOMING_ENTRIES_1223 = "on";
  const ahead = await call("/api/search/upcoming-entries?q=far%20ahead");
  assert.equal(ahead.status, 200, JSON.stringify(ahead.data));
  assert.equal(ahead.data.results[0].horseName, "Far Ahead");
  assert.equal(ahead.data.results[0].nextEntry.raceDate, "2027-04-10");
  assert.equal(ahead.data.results[0].when, "Entered");
  const old = await call("/api/search/upcoming-entries?q=old%20yearling");
  assert.equal(old.status, 200, JSON.stringify(old.data));
  const yearling = old.data.results.find((row) => row.horseName === "Old Yearling");
  assert.ok(yearling, JSON.stringify(old.data));
  assert.equal(yearling.lastRace.raceDate, "2024-06-01");
  assert.equal(yearling.when, "Ran");
});

test("pagination returns a page and the top bar can ask for 8", async () => {
  process.env.FEATURE_SEARCH_UPCOMING_ENTRIES_1223 = "on";
  const first = await call("/api/search/upcoming-entries?q=classic%20legacy&limit=1&offset=0");
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.equal(first.data.limit, 1);
  assert.equal(first.data.results.length <= 1, true);
  const capped = await call("/api/search/upcoming-entries?q=classic%20legacy&limit=80");
  assert.equal(capped.data.limit, 50);
});

test("FormFav is asked only when local data has no exact name, then the saved horse is found locally", async () => {
  process.env.FEATURE_SEARCH_UPCOMING_ENTRIES_1223 = "on";
  mockFormFav();
  clearFormFavReadCache();
  clearUpcomingEntrySearchCache();
  const local = await call("/api/search/upcoming-entries?q=classic%20legacy");
  assert.equal(local.status, 200);
  assert.equal(formFavCalls.length, 0);
  const missing = await call("/api/search/upcoming-entries?q=missing%20exact");
  assert.equal(missing.status, 200, JSON.stringify(missing.data));
  const hit = missing.data.results.find((row) => row.horseName === "Missing Exact");
  assert.ok(hit, JSON.stringify(missing.data));
  assert.equal(hit.sire, "Sire");
  assert.equal(hit.horseKey, "gallops|missing exact");
  const firstCalls = formFavCalls.length;
  assert.equal(firstCalls > 0, true);
  assert.equal(lastSearchExternalSaveCount(), 1);
  const saved = (await db.query("select horse_name, external_id, sire from stayblz_horses where horse_key = 'gallops|missing exact'")).rows[0];
  assert.equal(saved.horse_name, "Missing Exact");
  assert.equal(saved.external_id, "9090");
  clearFormFavReadCache();
  clearUpcomingEntrySearchCache();
  const again = await call("/api/search/upcoming-entries?q=missing%20exact");
  assert.equal(again.status, 200, JSON.stringify(again.data));
  assert.equal(again.data.results.some((row) => row.horseName === "Missing Exact"), true);
  assert.equal(formFavCalls.length, firstCalls);
  assert.equal(JSON.stringify(missing.data).includes("test-formfav-key"), false);
  const features = await call("/api/features");
  assert.equal(features.status, 200);
  assert.equal(typeof features.data.stayblzHorseCount, "number");
  assert.equal(features.data.stayblzHorseCount > 0, true);
});

test("a signed-in search marks followed horses, and follow plus the horse page use the saved key", async () => {
  process.env.FEATURE_SEARCH_UPCOMING_ENTRIES_1223 = "on";
  mockFormFav();
  const search = await call("/api/search/upcoming-entries?q=classic%20legacy", { who: token });
  assert.equal(search.status, 200, JSON.stringify(search.data));
  assert.equal(search.data.results[0].isFollowed, false);
  const followName = search.data.results[0].follow.formfavName;
  const added = await call("/api/my-racing/virtual", {
    method: "POST",
    who: token,
    body: { source: "formfav", formfavName: followName, formfavCode: "gallops" },
  });
  assert.equal(added.status, 201, JSON.stringify(added.data));
  assert.equal(added.data.horse.formfav.name, followName);
  assert.equal(added.data.horse.formfav.code, "gallops");
  const again = await call("/api/search/upcoming-entries?q=classic%20legacy", { who: token });
  assert.equal(again.data.results[0].isFollowed, true);
  const history = await call("/api/public/racing-horses/history?code=gallops&name=Classic%20Legacy%20(KY)");
  assert.equal(history.status, 200, JSON.stringify(history.data));
  assert.equal(history.data.races.some((race) => race.date === "2026-12-26" && race.raceNumber === 7 && race.status === "entered"), true);
  const page = await call("/api/public/racing-horses/share?code=gallops&name=Classic%20Legacy%20(KY)");
  assert.equal(page.status, 200, JSON.stringify(page.data));
});

test("limit=8 and limit=20 share the same total and first horse", async () => {
  process.env.FEATURE_SEARCH_UPCOMING_ENTRIES_1223 = "on";
  clearUpcomingEntrySearchCache();
  const eight = await call("/api/search/upcoming-entries?q=classic%20legacy&limit=8");
  const twenty = await call("/api/search/upcoming-entries?q=classic%20legacy&limit=20");
  assert.equal(eight.status, 200, JSON.stringify(eight.data));
  assert.equal(twenty.status, 200, JSON.stringify(twenty.data));
  assert.equal(eight.data.limit, 8);
  assert.equal(twenty.data.limit, 20);
  assert.equal(eight.data.total, twenty.data.total);
  assert.equal(eight.data.results[0].horseKey, twenty.data.results[0].horseKey);
  assert.equal(eight.data.results[0].nextEntry.raceDate, "2026-12-26");
});

test("a slow local source still returns Classic Legacy instead of an empty timeout page", async () => {
  process.env.FEATURE_SEARCH_UPCOMING_ENTRIES_1223 = "on";
  process.env.SEARCH_UPCOMING_ENTRIES_BUDGET_MS = "80";
  clearUpcomingEntrySearchCache();
  setUpcomingEntrySearchTestTiming({ slowDelayMs: 250 });
  const started = Date.now();
  const found = await call("/api/search/upcoming-entries?q=classic%20legacy&limit=8");
  const elapsed = Date.now() - started;
  setUpcomingEntrySearchTestTiming(null);
  delete process.env.SEARCH_UPCOMING_ENTRIES_BUDGET_MS;
  clearUpcomingEntrySearchCache();
  assert.equal(found.status, 200, JSON.stringify(found.data));
  assert.equal(found.data.total >= 1, true, JSON.stringify(found.data));
  assert.equal(found.data.results.some((row) => row.horseName === "Classic Legacy (KY)"), true);
  assert.equal(elapsed < 250, true, "fast sources should answer before the slow history delay finishes");
});

test("a full local timeout still returns 200 with partial true", async () => {
  process.env.FEATURE_SEARCH_UPCOMING_ENTRIES_1223 = "on";
  process.env.SEARCH_UPCOMING_ENTRIES_BUDGET_MS = "40";
  clearUpcomingEntrySearchCache();
  setUpcomingEntrySearchTestTiming({ delayMs: 250 });
  const started = Date.now();
  const found = await call("/api/search/upcoming-entries?q=classic%20legacy&limit=8");
  const elapsed = Date.now() - started;
  setUpcomingEntrySearchTestTiming(null);
  delete process.env.SEARCH_UPCOMING_ENTRIES_BUDGET_MS;
  clearUpcomingEntrySearchCache();
  assert.equal(found.status, 200, JSON.stringify(found.data));
  assert.equal(found.data.partial, true);
  assert.equal(Array.isArray(found.data.results), true);
  assert.equal(elapsed < 1000, true, "timeout search took " + elapsed + "ms");
});

test("a warm repeat of the same search stays well under a second", async () => {
  process.env.FEATURE_SEARCH_UPCOMING_ENTRIES_1223 = "on";
  clearUpcomingEntrySearchCache();
  const first = await call("/api/search/upcoming-entries?q=classic%20legacy&limit=8");
  assert.equal(first.status, 200, JSON.stringify(first.data));
  const started = Date.now();
  const warm = await call("/api/search/upcoming-entries?q=classic%20legacy&limit=8");
  const elapsed = Date.now() - started;
  assert.equal(warm.status, 200, JSON.stringify(warm.data));
  assert.equal(warm.data.total, first.data.total);
  assert.equal(warm.data.results[0].horseName, "Classic Legacy (KY)");
  assert.equal(elapsed < 200, true, "warm search took " + elapsed + "ms");
});

test("a full-name search returns the same last race as a partial search", async () => {
  process.env.FEATURE_SEARCH_UPCOMING_ENTRIES_1223 = "on";
  clearUpcomingEntrySearchCache();
  const partial = await call("/api/search/upcoming-entries?q=barnyard");
  const full = await call("/api/search/upcoming-entries?q=we%20got%20barnyard");
  assert.equal(partial.status, 200, JSON.stringify(partial.data));
  assert.equal(full.status, 200, JSON.stringify(full.data));
  const partialHit = partial.data.results.find((row) => row.horseName === "We Got Barnyard");
  const fullHit = full.data.results.find((row) => row.horseName === "We Got Barnyard");
  assert.equal(partialHit.lastRace.raceDate, "2023-09-30");
  assert.equal(fullHit.lastRace.raceDate, "2023-09-30");
});

test("an exact-name search fills last race from stored FormFav history", async () => {
  process.env.FEATURE_SEARCH_UPCOMING_ENTRIES_1223 = "on";
  clearUpcomingEntrySearchCache();
  const found = await call("/api/search/upcoming-entries?q=exact%20last");
  assert.equal(found.status, 200, JSON.stringify(found.data));
  const horse = found.data.results.find((row) => row.horseName === "Exact Last");
  assert.ok(horse, JSON.stringify(found.data));
  assert.equal(horse.lastRace.raceDate, "2023-09-30");
});

test("an exact-name search fills last race from the stored horse key", async () => {
  process.env.FEATURE_SEARCH_UPCOMING_ENTRIES_1223 = "on";
  clearUpcomingEntrySearchCache();
  const found = await call("/api/search/upcoming-entries?q=keyed%20last");
  assert.equal(found.status, 200, JSON.stringify(found.data));
  const horse = found.data.results.find((row) => row.horseName === "Keyed Last");
  assert.ok(horse, JSON.stringify(found.data));
  assert.equal(horse.lastRace.raceDate, "2024-05-24");
  assert.equal(found.data.partial, false);
});

test("slow last-race fill still returns Classic Legacy instead of an empty timeout page", async () => {
  process.env.FEATURE_SEARCH_UPCOMING_ENTRIES_1223 = "on";
  process.env.SEARCH_UPCOMING_ENTRIES_BUDGET_MS = "80";
  clearUpcomingEntrySearchCache();
  setUpcomingEntrySearchTestTiming({ fillDelayMs: 400 });
  const started = Date.now();
  const found = await call("/api/search/upcoming-entries?q=classic%20legacy&limit=8");
  const elapsed = Date.now() - started;
  setUpcomingEntrySearchTestTiming(null);
  delete process.env.SEARCH_UPCOMING_ENTRIES_BUDGET_MS;
  clearUpcomingEntrySearchCache();
  assert.equal(found.status, 200, JSON.stringify(found.data));
  assert.equal(found.data.partial, true);
  assert.equal(found.data.total >= 1, true, JSON.stringify(found.data));
  assert.equal(found.data.results.some((row) => /classic legacy/i.test(row.horseName)), true, JSON.stringify(found.data));
  assert.equal(found.data.results.length > 0, true);
  assert.equal(elapsed < 1000, true, "slow fill search took " + elapsed + "ms");
});

test("slow last-race fill keeps already-found horses for suffix, harness, upcoming, and historical searches", async () => {
  process.env.FEATURE_SEARCH_UPCOMING_ENTRIES_1223 = "on";
  process.env.SEARCH_UPCOMING_ENTRIES_BUDGET_MS = "80";
  const cases = [
    { q: "night harbour", match: /night harbour/i },
    { q: "night harbour (ire)", match: /night harbour/i },
    { q: "southern cross", match: /southern cross/i },
    { q: "southern cross (aus)", match: /southern cross/i },
    { q: "pace star", match: /pace star/i },
    { q: "far ahead", match: /far ahead/i },
    { q: "entry only", match: /entry only/i },
    { q: "old yearling", match: /old yearling/i },
    { q: "we got barnyard", match: /we got barnyard/i },
  ];
  for (const row of cases) {
    clearUpcomingEntrySearchCache();
    setUpcomingEntrySearchTestTiming({ fillDelayMs: 400 });
    const found = await call("/api/search/upcoming-entries?q=" + encodeURIComponent(row.q) + "&limit=8");
    setUpcomingEntrySearchTestTiming(null);
    assert.equal(found.status, 200, row.q + " " + JSON.stringify(found.data));
    assert.equal(found.data.partial, true, row.q + " " + JSON.stringify(found.data));
    assert.equal(found.data.total >= 1, true, row.q + " " + JSON.stringify(found.data));
    assert.equal(found.data.results.some((hit) => row.match.test(hit.horseName)), true, row.q + " " + JSON.stringify(found.data));
  }
  delete process.env.SEARCH_UPCOMING_ENTRIES_BUDGET_MS;
  clearUpcomingEntrySearchCache();
});

test("a broad partial search does not fan out per-horse last-race lookups", async () => {
  process.env.FEATURE_SEARCH_UPCOMING_ENTRIES_1223 = "on";
  clearUpcomingEntrySearchCache();
  for (let i = 1; i <= 46; i += 1) {
    const name = "Classic Runner " + String(i).padStart(2, "0");
    await db.query(
      `insert into horse_career_starts (horse_key, horse_name, source, race_date, track_name, track_norm, race_number, trainer, finish_position)
       values ($1, $2, 'sporting_life', '2024-03-01', 'Oaklawn Park', 'oaklawn-park', 3, 'Broad Trainer', 4)`,
      ["gallops|" + name.toLowerCase(), name],
    );
  }
  const found = await call("/api/search/upcoming-entries?q=classic&limit=50");
  assert.equal(found.status, 200, JSON.stringify(found.data));
  assert.equal(found.data.total >= 46, true, JSON.stringify(found.data));
  assert.equal(found.data.results.some((row) => /classic legacy/i.test(row.horseName)), true);
  assert.equal(lastSearchFillLookupCount() <= 8, true, "fill lookups: " + lastSearchFillLookupCount());
  clearUpcomingEntrySearchCache();
  for (let i = 1; i <= 24; i += 1) {
    const name = "River Horse " + String(i).padStart(2, "0");
    await db.query(
      `insert into horse_career_starts (horse_key, horse_name, source, race_date, track_name, track_norm, race_number, trainer, finish_position)
       values ($1, $2, 'sporting_life', '2024-04-01', 'Keeneland', 'keeneland', 2, 'River Trainer', 3)`,
      ["gallops|" + name.toLowerCase(), name],
    );
  }
  const river = await call("/api/search/upcoming-entries?q=river&limit=50");
  assert.equal(river.status, 200, JSON.stringify(river.data));
  assert.equal(river.data.total >= 24, true, JSON.stringify(river.data));
  assert.equal(lastSearchFillLookupCount() <= 8, true, "river fill lookups: " + lastSearchFillLookupCount());
  clearUpcomingEntrySearchCache();
  for (let i = 1; i <= 20; i += 1) {
    const name = "Pace Runner " + String(i).padStart(2, "0");
    await db.query(
      `insert into horse_career_starts (horse_key, horse_name, source, race_date, track_name, track_norm, race_number, trainer, finish_position)
       values ($1, $2, 'sporting_life', '2024-05-01', 'Meadowlands', 'meadowlands', 5, 'Pace Trainer', 2)`,
      ["harness|" + name.toLowerCase(), name],
    );
  }
  const pace = await call("/api/search/upcoming-entries?q=pace&limit=50");
  assert.equal(pace.status, 200, JSON.stringify(pace.data));
  assert.equal(pace.data.total >= 20, true, JSON.stringify(pace.data));
  assert.equal(lastSearchFillLookupCount() <= 8, true, "pace fill lookups: " + lastSearchFillLookupCount());
});

test("an exact-name search still fills last race and stored metadata", async () => {
  process.env.FEATURE_SEARCH_UPCOMING_ENTRIES_1223 = "on";
  clearUpcomingEntrySearchCache();
  await db.query(
    "insert into stayblz_horses (horse_key, code, horse_name, name_norm, source) values ('gallops|classic fill', 'gallops', 'Classic Fill', 'classic fill', 'formfav')",
  );
  await db.query(
    "insert into racing_horses (name, sex, foaled_year, sire, dam) values ('Classic Fill', 'filly', 2021, 'Fill Sire', 'Fill Dam')",
  );
  await db.query(
    `insert into horse_career_starts (horse_key, horse_name, source, race_date, track_name, track_norm, race_number, trainer, finish_position)
     values ('gallops|classic fill', 'Classic Fill', 'sporting_life', '2025-11-02', 'Churchill Downs', 'churchill-downs', 6, 'Fill Trainer', 1)`,
  );
  const found = await call("/api/search/upcoming-entries?q=classic%20fill&limit=8");
  assert.equal(found.status, 200, JSON.stringify(found.data));
  const horse = found.data.results.find((row) => row.horseName === "Classic Fill");
  assert.ok(horse, JSON.stringify(found.data));
  assert.equal(horse.lastRace.raceDate, "2025-11-02");
  assert.equal(horse.sex, "filly");
  assert.equal(horse.foalYear, 2021);
  assert.equal(horse.age, new Date().getUTCFullYear() - 2021);
  assert.equal(horse.sire, "Fill Sire");
  assert.equal(horse.dam, "Fill Dam");
  const exact = await call("/api/search/upcoming-entries?q=classic%20legacy&limit=8");
  assert.equal(exact.status, 200, JSON.stringify(exact.data));
  const legacy = exact.data.results.find((row) => /classic legacy/i.test(row.horseName));
  assert.ok(legacy, JSON.stringify(exact.data));
  assert.equal(legacy.lastRace.raceDate, "2026-12-20");
  assert.equal(legacy.sire, "Into Mischief");
  assert.equal(legacy.dam, "Distorted Legacy");
  assert.equal(legacy.sex, "colt");
  const suffixed = await call("/api/search/upcoming-entries?q=night%20harbour&limit=8");
  assert.equal(suffixed.status, 200, JSON.stringify(suffixed.data));
  const harbour = suffixed.data.results.find((row) => /night harbour/i.test(row.horseName));
  assert.ok(harbour, JSON.stringify(suffixed.data));
  assert.match(harbour.horseName, /Night Harbour( \(IRE\))?/);
  assert.equal(harbour.lastRace.raceDate, "2026-08-14");
  assert.equal(harbour.sire, "Sea The Stars");
  assert.equal(harbour.dam, "Harbour Light");
  assert.equal(harbour.sex, "filly");
  assert.equal(harbour.foalYear, 2022);
  const harness = await call("/api/search/upcoming-entries?q=pace%20star&limit=8");
  assert.equal(harness.status, 200, JSON.stringify(harness.data));
  const paceStar = harness.data.results.find((row) => row.horseName === "Pace Star");
  assert.ok(paceStar, JSON.stringify(harness.data));
  assert.equal(paceStar.code, "harness");
  assert.equal(paceStar.nextEntry.raceDate, "2026-12-28");
  assert.equal(paceStar.lastRace.raceDate, "2026-09-01");
  const upcoming = await call("/api/search/upcoming-entries?q=entry%20only&limit=8");
  assert.equal(upcoming.status, 200, JSON.stringify(upcoming.data));
  const entryOnly = upcoming.data.results.find((row) => row.horseName === "Entry Only");
  assert.ok(entryOnly, JSON.stringify(upcoming.data));
  assert.equal(entryOnly.when, "Entered");
  assert.equal(entryOnly.nextEntry.raceDate, "2026-12-29");
  const historical = await call("/api/search/upcoming-entries?q=old%20yearling&limit=8");
  assert.equal(historical.status, 200, JSON.stringify(historical.data));
  const yearling = historical.data.results.find((row) => row.horseName === "Old Yearling");
  assert.ok(yearling, JSON.stringify(historical.data));
  assert.equal(yearling.lastRace.raceDate, "2024-06-01");
  assert.equal(yearling.when, "Ran");
});
