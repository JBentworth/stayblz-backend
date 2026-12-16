// Horse page: earnings notes are not race results, a horse is not its own parent on the page,
// and the profile and My horses list finish in two database round trips.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";

const { installDatabase } = require("./support/pgrest.cjs");
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { parentForDisplay, withoutSelfParent } = require("../dist/lib/parentage");
const { isEarningsSummary, presentPost } = require("../dist/lib/earningsRecord");
const { quarterHorseOverwritten, damIsSelf } = require("../dist/lib/horseBackfill");
const { databaseFetch, resetDatabaseGate } = require("../dist/lib/dbGate");
const { judge, withFuturityAge } = require("../dist/lib/nominationEligibility");

const owner = "a1111111-1111-4111-8111-111111111111";
const TRIP = Number(process.env.HORSE_PAGE_TRIP_MS || 40);
let database;
let server;
let origin;
let token;

async function call(path, options = {}) {
  const response = await fetch(origin + path, {
    method: options.method ?? "GET",
    headers: {
      Authorization: "Bearer " + token,
      ...(options.body ? { "Content-Type": "application/json" } : {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

/** Counts how many times queries wait on each other. Parallel calls share a wave. */
function countWaves(ms) {
  const orig = supabase.from;
  const stats = { queries: 0, waves: 0 };
  let inflight = 0;
  let wave = 0;
  supabase.from = (table) => {
    const query = orig(table);
    const run = query.then.bind(query);
    query.then = (ok, fail) => {
      if (inflight === 0) wave += 1;
      inflight += 1;
      stats.queries += 1;
      stats.waves = wave;
      const finish = () => {
        inflight -= 1;
      };
      return run(
        (value) => new Promise((resolve) => setTimeout(() => {
          finish();
          resolve(ok ? ok(value) : value);
        }, ms)),
        (error) => new Promise((resolve, reject) => setTimeout(() => {
          finish();
          if (fail) resolve(fail(error));
          else reject(error);
        }, ms)),
      );
    };
    return query;
  };
  return {
    stats,
    reset() {
      inflight = 0;
      wave = 0;
      stats.queries = 0;
      stats.waves = 0;
    },
    restore() {
      supabase.from = orig;
    },
  };
}

before(async () => {
  database = await installDatabase(supabase);
  await database.db.query("insert into auth.users(id, email) values ($1, $2)", [owner, "owner@example.test"]);
  await database.db.query("select public.ensure_account($1)", [owner]);
  token = auth.createSession({ id: owner, username: "owner@example.test", displayName: "Owner", role: "member", email: "owner@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

test("a horse is not shown as its own sire or dam", () => {
  assert.equal(parentForDisplay("XS NME", "XS NME"), "");
  assert.equal(parentForDisplay("XS NME", "xs  nme"), "");
  assert.equal(parentForDisplay("XS NME", "Real Dam"), "Real Dam");
  assert.deepEqual(withoutSelfParent("XS NME", { sire: "Dash", dam: "XS NME", runnerId: 4 }), { sire: "Dash", runnerId: 4 });
});

test("an earnings title is not a race result", () => {
  for (const title of [
    "Life Time Earnings",
    "Lifetime Earnings",
    "Lifetime Earnings 2024",
    "Life Time Earnings:",
    "Career Earnings",
    "CAREER EARNINGS",
    "life-time earnings",
    "Earnings",
  ]) {
    assert.equal(isEarningsSummary(title), true, title);
  }
  assert.equal(isEarningsSummary("Earnings Stakes"), false);
  assert.equal(isEarningsSummary("Golden Hour Stakes"), false);
  assert.equal(isEarningsSummary("Career Earnings Stakes"), false);
  const shown = presentPost({
    kind: "result",
    body: "",
    result: { raceName: "Life Time Earnings", finish: null, earningsCents: 92912000, track: "Note" },
  });
  assert.equal(shown.kind, "horse_update");
  assert.equal(shown.result, null);
  assert.match(shown.body, /Life Time Earnings/);
  assert.match(shown.body, /929,120/);
  assert.equal(presentPost({ kind: "result", body: "Won it", result: { raceName: "Allowance", finish: 1 } }).kind, "result");
});

test("a futurity with no age on file is a 2-year-old race, and a stallion is not entered in one", () => {
  const rules = {
    year: 2027, eligibilityBreed: "quarter_horse", eligibilitySexes: [], foalYearMin: null, foalYearMax: null,
    ageMin: null, ageMax: null, stateBred: null, requiredSire: "", requiresSireNomination: false, nominatesUnborn: false,
  };
  const judged = (sex, year) => judge(
    {
      id: owner, name: "Open Me", breed: "quarter_horse", sex, foaledYear: year, sire: "Dash", dam: "Queen",
      stateBred: null, stateConflict: false, inFoalTo: null, coverDate: null, inFoalConflict: false, coverConflict: false,
    },
    withFuturityAge(rules, "2027 Rainbow Futurity"),
    "/horses/" + owner,
    false,
  );
  assert.equal(judged("stallion", 2010).bucket, "ineligible");
  assert.equal(judged("stallion", 2025).bucket, "ineligible");
  assert.equal(judged("colt", 2025).bucket, "eligible");
  assert.equal(withFuturityAge({ ...rules, ageMin: 3, ageMax: 3 }, "Futurity").ageMin, 3);
});

test("a stored self dam and an overwritten Quarter Horse breed are the backfill rows", () => {
  assert.equal(damIsSelf({ name: "XS NME", dam: "XS NME" }), true);
  assert.equal(damIsSelf({ name: "XS NME", dam: "xs  nme" }), true);
  assert.equal(damIsSelf({ name: "XS NME", dam: "" }), false);
  assert.equal(damIsSelf({ name: "XS NME", dam: "Real Dam" }), false);
  const linked = { breed: "Thoroughbred", formfav_code: "gallops", ownership_breed: null, registry: "", qhCatalog: false };
  assert.equal(quarterHorseOverwritten({ ...linked, ownership_breed: "quarter_horse" }), true);
  assert.equal(quarterHorseOverwritten({ ...linked, registry: "AQHA" }), true);
  assert.equal(quarterHorseOverwritten({ ...linked, qhCatalog: true }), true);
  assert.equal(quarterHorseOverwritten(linked), false);
  assert.equal(quarterHorseOverwritten({ ...linked, breed: "Quarter Horse", registry: "AQHA" }), false);
});

test("reads wait for a free database call, and a failed read is tried once", async () => {
  resetDatabaseGate();
  const previousGate = process.env.DB_REQUEST_GATE;
  const previous = process.env.DB_REQUEST_GATE_LIMIT;
  process.env.DB_REQUEST_GATE = "on";
  process.env.DB_REQUEST_GATE_LIMIT = "4";
  let inflight = 0;
  let max = 0;
  const limited = databaseFetch(async () => {
    inflight += 1;
    max = Math.max(max, inflight);
    await new Promise((resolve) => setTimeout(resolve, 15));
    const over = inflight > 4;
    inflight -= 1;
    return new Response(over ? "no" : "ok", { status: over ? 503 : 200 });
  });
  const results = await Promise.all(Array.from({ length: 12 }, () => limited("http://db.example/rest")));
  assert.equal(max <= 4, true);
  assert.ok(results.every((row) => row.status === 200));

  let gets = 0;
  const flaky = databaseFetch(async (_input, init) => {
    if (String(init?.method ?? "GET").toUpperCase() === "POST") return new Response("no", { status: 503 });
    gets += 1;
    return new Response(gets === 1 ? "no" : "ok", { status: gets === 1 ? 503 : 200 });
  });
  assert.equal((await flaky("http://db.example/rest")).status, 200);
  assert.equal(gets, 2);
  assert.equal((await flaky("http://db.example/rest", { method: "POST" })).status, 503);

  let timeouts = 0;
  const aborting = databaseFetch(async () => {
    timeouts += 1;
    const error = new Error("The operation was aborted due to timeout");
    error.name = "TimeoutError";
    throw error;
  });
  await assert.rejects(() => aborting("http://db.example/rest"), /aborted due to timeout/);
  assert.equal(timeouts, 1, "a timed-out read is not issued a second time");

  resetDatabaseGate();
  process.env.DB_REQUEST_GATE = "ON";
  let open = 0;
  let openMax = 0;
  const uncapped = databaseFetch(async () => {
    open += 1;
    openMax = Math.max(openMax, open);
    await new Promise((resolve) => setTimeout(resolve, 10));
    open -= 1;
    return new Response("ok", { status: 200 });
  });
  await Promise.all(Array.from({ length: 8 }, () => uncapped("http://db.example/rest")));
  assert.equal(openMax, 8);

  if (previous === undefined) delete process.env.DB_REQUEST_GATE_LIMIT;
  else process.env.DB_REQUEST_GATE_LIMIT = previous;
  if (previousGate === undefined) delete process.env.DB_REQUEST_GATE;
  else process.env.DB_REQUEST_GATE = previousGate;
  resetDatabaseGate();
});

test("earnings notes, self parentage, and horse-page round trips", async () => {
  const created = await call("/api/community/horses", {
    method: "POST",
    body: { name: "XS NME", breed: "Quarter Horse", sex: "mare", sire: "Dash", dam: "XS NME", foaledYear: 2018 },
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const id = created.data.horse.id;
  assert.equal(created.data.horse.dam, "");
  assert.equal(created.data.horse.sire, "Dash");

  const saved = await call(`/api/community/horses/${id}`, {
    method: "PATCH",
    body: { name: "XS NME", breed: "Quarter Horse", sex: "mare", sire: "Dash", dam: "", foaledYear: 2018 },
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.horse.dam, "");
  const stored = await database.db.query("select dam from owner_horses where id = $1", [id]);
  assert.equal(stored.rows[0].dam, "XS NME");

  const note = await call(`/api/community/horses/${id}/records`, {
    method: "POST",
    body: { raceDate: "2024-01-01", track: "Note", raceName: "Life Time Earnings", earnings: "929120", share: true, shareText: "" },
  });
  assert.equal(note.status, 201, JSON.stringify(note.data));
  assert.equal(note.data.record.earningsSummary, true);
  const race = await call(`/api/community/horses/${id}/records`, {
    method: "POST",
    body: { raceDate: "2024-06-01", track: "Los Alamitos", raceName: "Allowance", finish: 1, earnings: "100", share: true },
  });
  assert.equal(race.status, 201, JSON.stringify(race.data));
  const posts = await call(`/api/community/horses/${id}/posts`);
  assert.equal(posts.status, 200);
  const earningsPost = posts.data.posts.find((post) => /Life Time Earnings/i.test(post.body));
  assert.ok(earningsPost);
  assert.equal(earningsPost.kind, "horse_update");
  assert.equal(earningsPost.result, null);
  const racePost = posts.data.posts.find((post) => post.result);
  assert.equal(racePost.kind, "achievement");
  assert.equal(racePost.result.raceName, "Allowance");

  const page = await call(`/api/community/horses/${id}`);
  assert.equal(page.data.horse.stats.earningsCents, 10000);
  assert.equal(page.data.horse.stats.starts, 1);
  assert.equal(page.data.horse.records.some((row) => row.earningsSummary), true);

  await database.db.query(
    "insert into community_posts (author_id, horse_id, kind, body, result, visibility) values ($1, $2, 'result', '', $3::jsonb, 'members')",
    [owner, id, JSON.stringify({ raceName: "Life Time Earnings", finish: null, earningsCents: 92912000, track: "Note", raceDate: "2024-01-01" })],
  );
  const again = await call(`/api/community/horses/${id}/posts`);
  const old = again.data.posts.find((post) => post.body.includes("929,120") || post.body.includes("Life Time Earnings"));
  assert.ok(old);
  assert.equal(old.kind, "horse_update");
  assert.equal(old.result, null);

  await database.db.query(
    "insert into owner_horses (owner_id, name, breed) select $1, 'Horse ' || g, 'Quarter Horse' from generate_series(1, 45) g",
    [owner],
  );
  const probe = countWaves(TRIP);
  try {
    const listedAt = Date.now();
    const listed = await call(`/api/community/people/${owner}/horses`);
    const listMs = Date.now() - listedAt;
    assert.equal(listed.status, 200, JSON.stringify(listed.data));
    assert.equal(listed.data.horses.length, 46);
    const listWaves = probe.stats.waves;
    const listQueries = probe.stats.queries;
    probe.reset();
    const horseAt = Date.now();
    const one = await call(`/api/community/horses/${id}`);
    const horseMs = Date.now() - horseAt;
    assert.equal(one.status, 200);
    assert.equal(one.data.horse.name, "XS NME");
    const horseWaves = probe.stats.waves;
    assert.equal(listWaves <= 2, true, `list took ${listWaves} waves`);
    assert.equal(horseWaves <= 2, true, `horse took ${horseWaves} waves`);
    const quiet = (waves) => waves * 300;
    console.log(JSON.stringify({
      tripMs: TRIP,
      list: { waves: listWaves, queries: listQueries, measuredMs: listMs, at300ms: quiet(listWaves), beforeWaves: 6, beforeAt300ms: quiet(6) },
      horse: { waves: horseWaves, queries: probe.stats.queries, measuredMs: horseMs, at300ms: quiet(horseWaves), beforeWaves: 6, beforeAt300ms: quiet(6) },
    }));
  } finally {
    probe.restore();
  }
});
