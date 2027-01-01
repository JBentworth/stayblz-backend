// Timeouts, stored fallbacks, canonical history keys, and short share/claim caches.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
process.env.FRESH_CACHE = "on";
process.env.FEATURE_HORSE_PAGE_HISTORY_1223 = "on";

const { app } = require("../dist/app");
const { supabase } = require("../dist/lib/supabase");
const { formfavShareId } = require("../dist/lib/horseShare");
const { clearFreshCache } = require("../dist/lib/freshCache");
const { loadPublicHorseHistory, historyCacheKey, canonicalHorseName } = require("../dist/lib/publicHorseHistory");
const { isFresh, recordNegativeProfileCheck, clearPublicHorseProfileChecks, loadPublicHorseProfile } = require("../dist/lib/publicHorseProfile");
const { clearClaimValueProfileCache } = require("../dist/lib/claimValueProfile");
const { clearEntriesAheadIndex } = require("../dist/lib/entriesAheadCards");

const owner = "a1111111-1111-4111-8111-111111111111";
let database, db, server, origin;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id, email) values ($1, $2)", [owner, "owner@example.test"]);
  await db.query("update accounts set email=$2, first_name='Pat', last_name='Owner', status='active' where id=$1", [owner, "owner@example.test"]);
  await db.query(
    "insert into formfav_horses (horse_key, code, horse_name, last_date) values ('gallops|aero star', 'gallops', 'Aero Star', '2026-11-20')",
  );
  const race = (await db.query(
    "insert into formfav_races (race_date, code, slug, track, country, race_number, race_name, race_class, distance, field_size) values ('2026-11-20', 'gallops', 'aqueduct', 'Aqueduct', 'us', 4, 'Allowance', 'Allowance', '1400m', 8) returning id",
  )).rows[0];
  const horse = (await db.query("select id from formfav_horses where horse_key = 'gallops|aero star'")).rows[0];
  await db.query(
    "insert into formfav_starts (race_id, horse_id, position) values ($1, $2, 1)",
    [race.id, horse.id],
  );
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  delete process.env.PUBLIC_HORSE_HISTORY_TIMEOUT_MS;
  delete process.env.PUBLIC_HORSE_SHARE_BUDGET_MS;
  delete process.env.PUBLIC_HORSE_SHARE_TIGHT_BUDGET;
  delete process.env.FRESH_CACHE;
  delete process.env.FEATURE_HORSE_PAGE_HISTORY_1223;
  if (server) await new Promise((resolve) => server.close(resolve));
  if (database) await database.close();
});

async function call(url) {
  const started = Date.now();
  const response = await fetch(origin + url);
  const data = await response.json().catch(() => null);
  return {
    status: response.status,
    data,
    timing: response.headers.get("server-timing") || "",
    ms: Date.now() - started,
  };
}

function delayQueries(ms) {
  const orig = supabase.from.bind(supabase);
  supabase.from = (table) => {
    const builder = orig(table);
    const wrap = (obj) => {
      if (!obj || typeof obj !== "object") return obj;
      return new Proxy(obj, {
        get(target, prop) {
          const value = target[prop];
          if (prop === "then") {
            return (ok, fail) =>
              new Promise((resolve) => setTimeout(resolve, ms)).then(() => value.call(target, ok, fail));
          }
          if (typeof value === "function") return (...args) => wrap(value.apply(target, args));
          return value;
        },
      });
    };
    return wrap(builder);
  };
  return () => {
    supabase.from = orig;
  };
}

test("canonical history keys fold case so Aero Star and aero star share one entry", () => {
  assert.equal(canonicalHorseName("  Aero   Star "), "aero star");
  assert.equal(historyCacheKey("gallops", "Aero Star"), historyCacheKey("gallops", "aero star"));
});

test("share, history, and claim-value send Server-Timing stage headers", async () => {
  clearFreshCache();
  clearClaimValueProfileCache();
  const id = formfavShareId({ code: "gallops", name: "Aero Star" });
  const share = await call("/api/public/horses/" + encodeURIComponent(id) + "/share");
  assert.equal(share.status, 200, JSON.stringify(share.data));
  assert.match(share.timing, /horse;dur=/);
  assert.match(share.timing, /total;dur=/);
  const history = await call("/api/public/racing-horses/history?code=gallops&name=Aero%20Star");
  assert.equal(history.status, 200, JSON.stringify(history.data));
  assert.match(history.timing, /history;dur=/);
  const claim = await call("/api/public/horses/" + encodeURIComponent(id) + "/claim-value");
  assert.equal(claim.status, 200, JSON.stringify(claim.data));
  assert.match(claim.timing, /claim;dur=/);
});

test("a history cache hit is shared across name casing", async () => {
  clearFreshCache();
  let loads = 0;
  const orig = supabase.from.bind(supabase);
  supabase.from = (table) => {
    loads += 1;
    return orig(table);
  };
  const first = await loadPublicHorseHistory("gallops", "Aero Star");
  const warmed = loads;
  loads = 0;
  const second = await loadPublicHorseHistory("gallops", "aero star");
  supabase.from = orig;
  assert.equal(first?.name, "Aero Star");
  assert.equal(second?.races?.length, first?.races?.length);
  assert.ok(warmed > 0, "the first history read should query stored rows");
  assert.equal(loads, 0, "a later mixed-case name should reuse the cached history");
});

test("history fresh-cache timeout returns stored or empty data with 200", async () => {
  clearFreshCache();
  process.env.PUBLIC_HORSE_HISTORY_TIMEOUT_MS = "20";
  const restore = delayQueries(80);
  const timed = await call("/api/public/racing-horses/history?code=gallops&name=Aero%20Star");
  restore();
  delete process.env.PUBLIC_HORSE_HISTORY_TIMEOUT_MS;
  assert.equal(timed.status, 200, JSON.stringify(timed.data));
  assert.equal(timed.data.historyRefreshing, true);
  assert.ok(Array.isArray(timed.data.races));
});

test("share budget returns an incomplete stored header instead of holding the request", async () => {
  clearFreshCache();
  process.env.PUBLIC_HORSE_SHARE_BUDGET_MS = "40";
  process.env.PUBLIC_HORSE_SHARE_TIGHT_BUDGET = "on";
  const restore = delayQueries(60);
  const id = formfavShareId({ code: "gallops", name: "Aero Star" });
  const share = await call("/api/public/horses/" + encodeURIComponent(id) + "/share");
  restore();
  delete process.env.PUBLIC_HORSE_SHARE_BUDGET_MS;
  delete process.env.PUBLIC_HORSE_SHARE_TIGHT_BUDGET;
  assert.equal(share.status, 200, JSON.stringify(share.data));
  assert.equal(share.data.name, "Aero Star");
  assert.equal(share.data.shareRefreshing, true);
  assert.ok(share.ms < 2500, `share took ${share.ms}ms`);
});

test("a cached share response is served immediately on the next read", async () => {
  clearFreshCache();
  const id = formfavShareId({ code: "gallops", name: "Aero Star" });
  const first = await call("/api/public/horses/" + encodeURIComponent(id) + "/share");
  assert.equal(first.status, 200, JSON.stringify(first.data));
  const second = await call("/api/public/horses/" + encodeURIComponent(id) + "/share");
  assert.equal(second.status, 200, JSON.stringify(second.data));
  assert.equal(second.data.name, first.data.name);
  assert.match(second.timing, /cache;dur=/);
  assert.ok(second.ms < 200, `cached share took ${second.ms}ms`);
});

test("negative Equibase and pedigree checks keep a stored profile fresh", async () => {
  clearPublicHorseProfileChecks();
  const profile = {
    name: "Checked Miss",
    code: "gallops",
    breed: "Thoroughbred",
    sex: null,
    color: null,
    foaled: null,
    foalYear: null,
    age: null,
    stateBred: null,
    country: null,
    breeder: null,
    owner: null,
    trainer: null,
    jockey: null,
    sire: null,
    dam: null,
    damSire: null,
    career: null,
    yearStats: [],
    surfaceSplits: [],
    distanceSplits: [],
    jockeys: [],
    workouts: [],
    sales: null,
    pedigree: [],
    family: { sire: null, dam: null, damsire: null, siblings: [], inbreeding: null, dosage: null, aptitude: null, summary: null },
    sources: [],
    fetchedAt: new Date().toISOString(),
    pqCheckedAt: new Date().toISOString(),
    equibaseCheckedAt: new Date().toISOString(),
    fillVersion: 5,
    refreshing: false,
  };
  assert.equal(isFresh(profile), true);
  recordNegativeProfileCheck("gallops", "Checked Miss", "fill");
  const loaded = await loadPublicHorseProfile("gallops", "Checked Miss");
  assert.equal(loaded.refreshing, false);
});

test("UUID claim-value reuses a short cache and does not scan 400 entries-ahead cards", async () => {
  clearClaimValueProfileCache();
  clearEntriesAheadIndex();
  clearFreshCache();
  const horseId = (await db.query(
    "insert into owner_horses(owner_id,name,breed,sex,visibility) values ($1,'Cache Claim Horse','Thoroughbred','filly','members') returning id",
    [owner],
  )).rows[0].id;
  const today = new Date().toISOString().slice(0, 10);
  await db.query(
    `insert into entries_ahead_cards (race_date, code, track_slug, country, track_name, races)
     values ($1, 'gallops', 'aqueduct', 'us', 'Aqueduct', $2::jsonb)`,
    [today, JSON.stringify([{ number: 3, runners: [{ name: "Cache Claim Horse", claimingPrice: 10000 }] }])],
  );
  let aheadReads = 0;
  const orig = supabase.from.bind(supabase);
  supabase.from = (table) => {
    if (table === "entries_ahead_cards") aheadReads += 1;
    return orig(table);
  };
  const first = await call("/api/public/horses/" + horseId + "/claim-value");
  const afterFirst = aheadReads;
  const second = await call("/api/public/horses/" + horseId + "/claim-value");
  supabase.from = orig;
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.equal(second.status, 200, JSON.stringify(second.data));
  assert.equal(first.data.horseName, "Cache Claim Horse");
  assert.ok(afterFirst <= 1, `first claim-value read entries_ahead_cards ${afterFirst} times`);
  assert.equal(aheadReads, afterFirst, "cached claim-value should not rescan entries-ahead cards");
});
