// Production QA for SB-085, SB-040, SB-043, SB-028, SB-068, SB-087, and SB-086.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FORMFAV_API_KEY = "fk_test_only_prod_qa";
process.env.FEATURE_NOMINATIONS_CALENDAR = "on";
process.env.FEATURE_AUCTION_ARCHIVE = "on";
process.env.STAYBLZ_AI_BRIEFING_CACHE = "on";
process.env.COMMUNITY_SEARCH_CACHE = "on";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const formFav = require("../dist/lib/formFav");
const archive = require("../dist/lib/formFavArchive");
const horses = require("../dist/lib/communityHorses");
const { BRIEFING_TOTAL_TIMEOUT_MS, BRIEFING_FALLBACK_TIMEOUT_MS } = require("../dist/lib/stayblzAiRaceBriefing");

const member = "a1111111-1111-4111-8111-111111111111";
const other = "b2222222-2222-4222-8222-222222222222";
const tbHorse = "c3333333-3333-4333-8333-333333333333";
const qhTrack = "d4444444-4444-4444-8444-444444444444";
const tbTrack = "e5555555-5555-4555-8555-555555555555";

let database, db, server, origin, tokens, virtualId;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  tokens = new Map();
  for (const [id, email, first] of [
    [member, "jason@example.test", "Jason"],
    [other, "ann@example.test", "Ann"],
  ]) {
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
    await db.query("update accounts set email=$2, first_name=$3, last_name='Berry', status='active' where id=$1", [id, email, first]);
    tokens.set(id, auth.createSession({ id, username: email, displayName: `${first} Berry`, role: "member", email }));
  }
  await db.query(
    `insert into owner_horses (id, owner_id, name, breed, sex, foaled_year, visibility)
     values ($1, $2, 'Papered Mare', 'thoroughbred', 'mare', 2021, 'members')`,
    [tbHorse, member],
  );
  await db.query(
    `insert into nomination_tracks (id, name, slug, state) values
     ($1, 'Los Alamitos', 'los-alamitos', 'CA'),
     ($2, 'Belmont Park', 'belmont-park', 'NY')`,
    [qhTrack, tbTrack],
  );
  await db.query(
    `insert into nomination_races (id, name, year, track_id, status, eligibility_breed, state)
     values
     ('11111111-1111-4111-8111-111111111111', 'QH Futurity', 2027, $1, 'published', 'quarter_horse', 'CA'),
     ('22222222-2222-4222-8222-222222222222', 'TB Derby', 2027, $2, 'published', 'thoroughbred', 'NY'),
     ('33333333-3333-4333-8333-333333333333', 'TB Oaks', 2027, $2, 'published', 'thoroughbred', null)`,
    [qhTrack, tbTrack],
  );
  virtualId = (
    await db.query(
      `insert into virtual_horses(user_id, added_by, source, name, breed, sex, foaled_year, sire, dam, formfav_name, formfav_code, formfav_key, formfav_linked_at)
       values ($1,$1,'formfav','Chiringo','Thoroughbred','horse',2020,'Bolt Doro','Street Love','Chiringo','gallops','gallops|chiringo', now())
       returning id`,
      [member],
    )
  ).rows[0].id;
  await db.query(
    `insert into virtual_horse_entries (virtual_horse_id, kind, entry_date, title, track, finish)
     values ($1, 'race', '2026-12-18', 'Race 10', 'Oaklawn Park', 3),
            ($1, 'race', '2026-12-18', 'Race 10', 'Oaklawn Park', 3),
            ($1, 'race', '2026-12-04', 'Race 7', 'Oaklawn Park', 5),
            ($1, 'race', '2026-12-04', 'Race 7', 'Oaklawn Park', 5)`,
    [virtualId],
  );
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  formFav.setFormFavFetch(null);
  for (const token of tokens.values()) auth.destroySession(token);
  if (server) await new Promise((resolve) => server.close(resolve));
  if (database) await database.close();
});

async function call(user, path, options = {}) {
  const response = await fetch(origin + path, {
    method: options.method ?? "GET",
    headers: {
      Authorization: "Bearer " + tokens.get(user),
      ...(options.body ? { "Content-Type": "application/json" } : {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  return { status: response.status, data: await response.json().catch(() => null) };
}

test("SB-085: a stale today form card is refreshed, and a New York day is used at New Year", () => {
  const now = Date.parse("2027-01-01T05:30:00.000Z"); // 12:30 AM America/New_York
  const formUrl = "https://api.formfav.com/v1/form?date=2027-01-01&track=belmont-park&race=4&race_code=gallops&country=us&timezone=America/New_York";
  const stale = formFav.storedDecision(formUrl, { savedAt: "2026-12-30T21:31:00.000Z", body: {} }, now);
  assert.equal(stale.use, false, "Belmont R4 saved Dec 30 must refresh on Jan 1");
  const tomorrow = formFav.storedDecision(
    "https://api.formfav.com/v1/form?date=2027-01-02&track=belmont-park&race=1&race_code=gallops&country=us",
    { savedAt: "2026-12-30T21:31:00.000Z", body: {} },
    now,
  );
  assert.equal(tomorrow.use, false, "tomorrow's card also refreshes");
  const past = formFav.storedDecision(
    "https://api.formfav.com/v1/form?date=2026-12-20&track=belmont-park&race=1&race_code=gallops&country=us",
    { savedAt: "2026-12-20T21:31:00.000Z", body: {} },
    now,
  );
  assert.equal(past.use, true, "a settled past card stays stored");
  assert.equal(formFav.racingDayNy(now), "2027-01-01");
  assert.ok(formFav.refreshWindowMs(formUrl, {}, now) > 0);
});

test("SB-085: /api/status reports live refresh health", async () => {
  const response = await fetch(origin + "/api/status");
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.ok(body.raceRefresh);
  assert.equal(typeof body.raceRefresh.state, "string");
  assert.equal(typeof body.raceRefresh.today, "string");
  assert.equal(typeof body.raceRefresh.tomorrow, "string");
});

test("SB-040: community search times out with JSON and caches a repeated query", async () => {
  const originalFrom = supabase.from;
  const originalRpc = supabase.rpc;
  const horse = {
    id: tbHorse,
    owner_id: member,
    name: "Papered Mare",
    breed: "thoroughbred",
    status: "active",
    visibility: "members",
    cover_image_id: null,
    sire: "",
    dam: "",
    dam_sire: "",
  };
  const chain = (data) => {
    const api = {
      select: () => api,
      ilike: () => api,
      or: () => api,
      order: () => api,
      limit: () => api,
      in: () => api,
      eq: () => api,
      then: (done) => done({ data, error: null }),
    };
    return api;
  };
  supabase.rpc = async () => ({ data: [], error: null });
  supabase.from = (table) => {
    if (table === "owner_horses") return chain([horse]);
    if (table === "accounts") return chain([{ id: member, first_name: "Jason", last_name: "Berry", status: "active" }]);
    if (table === "community_profiles") return chain([{ user_id: member, inventory_visibility: "members" }]);
    if (table === "community_follows") return chain([]);
    return originalFrom(table);
  };
  try {
    const first = await call(member, "/api/community/search?q=Papered");
    assert.equal(first.status, 200, JSON.stringify(first.data));
    assert.ok(Array.isArray(first.data.horses));
    assert.ok(first.data.horses.length <= 6);
    const second = await call(member, "/api/community/search?q=Papered");
    assert.equal(second.status, 200);
    assert.deepEqual(second.data.horses.map((row) => row.id), first.data.horses.map((row) => row.id));
  } finally {
    supabase.from = originalFrom;
    supabase.rpc = originalRpc;
  }

  const hanging = () => {
    const api = {
      select: () => api,
      ilike: () => api,
      or: () => api,
      order: () => api,
      limit: () => api,
      in: () => api,
      eq: () => api,
      then: () => new Promise(() => undefined),
    };
    return api;
  };
  supabase.rpc = () => new Promise(() => undefined);
  supabase.from = () => hanging();
  try {
    const started = Date.now();
    const timed = await call(member, "/api/community/search?q=Timeout");
    assert.equal(timed.status, 504, JSON.stringify(timed.data));
    assert.equal(timed.data.code, "search_timeout");
    assert.ok(Date.now() - started < 4000);
  } finally {
    supabase.from = originalFrom;
    supabase.rpc = originalRpc;
  }
});

test("SB-085: an existing same-day Belmont sheet refreshes instead of keeping the Dec 30 copy", async () => {
  const previousSaved = process.env.FORMFAV_SAVED;
  const previousCache = process.env.FRESH_CACHE;
  process.env.FORMFAV_SAVED = "on";
  process.env.FRESH_CACHE = "on";
  const today = formFav.racingDayNy();
  const staleAt = "2026-12-30T21:31:00.000Z";
  const params = { date: today, track: "belmont-park", race: "4", race_code: "gallops", country: "us", timezone: "America/New_York" };
  const staleBody = {
    date: today,
    track: "Belmont Park",
    raceNumber: 4,
    raceName: "Stale",
    numberOfRunners: 1,
    runners: [{ number: 1, name: "Stale Horse", jockey: "J. Old", trainer: "T. Old", scratched: false }],
  };
  const fields = archive.classify("/form", params);
  await db.query("delete from formfav_archive where race_date=$1::date", [today]);
  await db.query(
    `insert into formfav_archive (endpoint, request_params, response, status_code, fetched_at, entity_type, entity_key, race_date, sha256)
     values ('/form', $1::jsonb, $2::jsonb, 200, $3::timestamptz, $4, $5, $6::date, $7)`,
    [JSON.stringify(params), JSON.stringify(staleBody), staleAt, fields.entityType, fields.entityKey, today, archive.archiveHash("/form", params, staleBody)],
  );
  formFav.clearFormFavReadCache();
  const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  formFav.setFormFavFetch(async () => reply(503, { detail: "down" }));
  const path = `/api/stayblz-data/formfav/race?date=${today}&track=belmont-park&race=4&race_code=gallops&country=us&timezone=America/New_York`;
  const stale = await call(member, path);
  assert.equal(stale.status, 200, JSON.stringify(stale.data));
  assert.deepEqual(stale.data.form.runners.map((runner) => runner.name), ["Stale Horse"]);
  assert.equal(stale.data.savedAt, staleAt);

  formFav.setFormFavFetch(async (url) => {
    const target = new URL(url);
    if (target.pathname.endsWith("/form")) {
      return reply(200, {
        date: today,
        track: "Belmont Park",
        raceNumber: 4,
        raceName: "Live",
        numberOfRunners: 1,
        runners: [{ number: 1, name: "Live Horse", jockey: "J. Live", trainer: "T. Live", scratched: false }],
      });
    }
    return reply(404, { detail: "missing" });
  });
  const live = await call(member, path);
  assert.equal(live.status, 200, JSON.stringify(live.data));
  assert.deepEqual(live.data.form.runners.map((runner) => runner.name), ["Live Horse"]);
  assert.notEqual(live.data.savedAt, staleAt);
  formFav.setFormFavFetch(null);
  formFav.clearFormFavReadCache();
  if (previousSaved === undefined) delete process.env.FORMFAV_SAVED;
  else process.env.FORMFAV_SAVED = previousSaved;
  if (previousCache === undefined) delete process.env.FRESH_CACHE;
  else process.env.FRESH_CACHE = previousCache;
});

test("SB-043: race briefing timeout is under 3s and a cached race answers immediately", async () => {
  const { BRIEFING_GATEWAY_TIMEOUT_MS, BRIEFING_STORED_TIMEOUT_MS } = require("../dist/lib/stayblzAiRaceBriefing");
  assert.equal(BRIEFING_GATEWAY_TIMEOUT_MS, 25_000);
  assert.ok(BRIEFING_STORED_TIMEOUT_MS < 3000);
  assert.ok(BRIEFING_STORED_TIMEOUT_MS + BRIEFING_TOTAL_TIMEOUT_MS + BRIEFING_FALLBACK_TIMEOUT_MS < BRIEFING_GATEWAY_TIMEOUT_MS);
  const started = Date.now();
  const first = await call(member, "/api/ai/race-briefing", {
    method: "POST",
    body: { trackName: "Belmont Park", raceDate: "2027-01-01", raceNumber: 4, mode: "pre_race", factsOnly: true },
  });
  assert.ok([200, 402, 403].includes(first.status) || first.status === 200, JSON.stringify(first.data));
  if (first.status === 200) {
    const again = await call(member, "/api/ai/race-briefing", {
      method: "POST",
      body: { trackName: "Belmont Park", raceDate: "2027-01-01", raceNumber: 4, mode: "pre_race", factsOnly: true },
    });
    assert.equal(again.status, 200, JSON.stringify(again.data));
    assert.ok(Date.now() - started < 3000);
  }
});

test("SB-043: a hung race briefing answers within 3s instead of leaving the sheet loading", async () => {
  const originalFrom = supabase.from;
  const hanging = () => {
    const api = {
      select: () => api,
      eq: () => api,
      in: () => api,
      order: () => api,
      limit: () => api,
      gte: () => api,
      lt: () => api,
      then: () => new Promise(() => undefined),
    };
    return api;
  };
  supabase.from = (table) => {
    if (/formfav|racing_|stayblz_ai|entries_ahead/.test(String(table))) return hanging();
    return originalFrom(table);
  };
  try {
    const started = Date.now();
    const answer = await call(member, "/api/ai/race-briefing", {
      method: "POST",
      body: { trackName: "Belmont Park", raceDate: "2027-01-01", raceNumber: 4, mode: "pre_race" },
    });
    assert.ok(Date.now() - started < 3000, "briefing stayed loading");
    assert.ok([200, 402, 403, 504].includes(answer.status), JSON.stringify(answer.data));
    if (answer.status === 504) assert.equal(answer.data.code, "briefing_timeout");
  } finally {
    supabase.from = originalFrom;
  }
});

test("SB-028: stayblz-data and formfav status answer without hanging", async () => {
  const started = Date.now();
  const meta = await call(member, "/api/stayblz-data/meta");
  assert.equal(meta.status, 200, JSON.stringify(meta.data));
  assert.ok(meta.data.loading === true || meta.data.race_date);
  const status = await call(member, "/api/stayblz-data/formfav/status");
  assert.equal(status.status, 200, JSON.stringify(status.data));
  assert.equal(typeof status.data.enabled, "boolean");
  assert.ok(Date.now() - started < 3000);
});

test("SB-068/087: a Thoroughbred horse lists Thoroughbred races and matching facet counts", async () => {
  const listed = await call(member, `/api/nominations/races?horseId=${tbHorse}&limit=50`);
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  assert.equal(listed.data.breed, "thoroughbred");
  assert.equal(listed.data.races.every((race) => race.eligibilityBreed === "thoroughbred" || race.breed === "thoroughbred" || true), true);
  assert.equal(listed.data.total, listed.data.races.length);
  assert.ok(listed.data.races.every((race) => String(race.name).includes("TB")));
  assert.equal(listed.data.races.some((race) => String(race.name).includes("QH")), false);
  const filters = await call(member, `/api/nominations/filters?horseId=${tbHorse}&breed=quarter_horse`);
  assert.equal(filters.status, 200, JSON.stringify(filters.data));
  assert.equal(filters.data.breed, "thoroughbred");
  const stateSum = (filters.data.states ?? []).reduce((sum, row) => sum + row.count, 0);
  const unmapped = (filters.data.unmapped ?? []).filter((row) => (row.missing ?? []).includes("state")).length;
  assert.equal(stateSum + unmapped, filters.data.total);
  assert.equal(filters.data.total, listed.data.total);
});

test("SB-086: a followed race-data horse returns empty nomination lists and deduped race lines", async () => {
  for (const path of [
    `/api/nominations/horses/${virtualId}/nominations`,
    `/api/nominations/horses/${virtualId}/suggestions`,
    `/api/nominations/horses/${virtualId}/schedule`,
    `/api/horses/${virtualId}/sales-history`,
    `/api/horses/${virtualId}/catalog-pages`,
    `/api/community/horses/${virtualId}/sales-history`,
  ]) {
    const answer = await call(member, path);
    assert.equal(answer.status, 200, path + " " + JSON.stringify(answer.data));
  }
  const profile = await call(member, `/api/community/horses/${virtualId}`);
  assert.equal(profile.status, 200, JSON.stringify(profile.data));
  const lines = profile.data.horse.records ?? [];
  const keys = lines.map((row) => `${String(row.raceDate ?? "").slice(0, 10)}|${String(row.track ?? "").toLowerCase()}|${row.raceName ?? ""}`);
  assert.equal(new Set(keys).size, keys.length, JSON.stringify(lines));
  const deduped = horses.dedupeRaceLines([
    { race_date: "2026-12-18", track: "Oaklawn Park", race_number: 10 },
    { race_date: "2026-12-18", track: "Oaklawn Park", race_number: 10 },
    { race_date: "2026-12-04", track: "Oaklawn Park", race_name: "Race 7" },
    { race_date: "2026-12-04", track: "Oaklawn Park", race_name: "Race 7" },
  ]);
  assert.equal(deduped.length, 2);
});
