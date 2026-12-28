// Saved-first meetings flags: a chosen stored copy is not stale, and a 250ms cutoff is not a partial outage.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FRESH_CACHE = "on";
process.env.FORMFAV_SAVED = "on";
process.env.FORMFAV_INDEX = "off";
const KEY = "fk_test_only_saved_first";
process.env.FORMFAV_API_KEY = KEY;

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const formFav = require("../dist/lib/formFav");
const { supabase } = require("../dist/lib/supabase");
const { installDatabase } = require("./support/pgrest.cjs");

const iso = (offsetDays) => new Date(Date.now() + offsetDays * 86400000).toISOString().slice(0, 10);
const TODAY = iso(0);
const TOMORROW = iso(1);
let server, origin, token, database, db;

const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  token = auth.createSession(auth.mockUser);
});

after(async () => {
  formFav.setFormFavFetch(null);
  delete process.env.FORMFAV_SAVED;
  delete process.env.FRESH_CACHE;
  auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function json(path, status = 200) {
  const response = await fetch(origin + "/api/stayblz-data/formfav" + path, { headers: { Authorization: "Bearer " + token } });
  const text = await response.text();
  assert.equal(response.status, status, path + " → " + text);
  assert.equal(text.includes(KEY), false);
  return JSON.parse(text);
}

async function clearMeetings() {
  await db.query("delete from formfav_archive");
  await db.query("delete from formfav_snapshots");
  await db.query("delete from formfav_entries");
  await db.query("delete from formfav_cards");
  await db.query("delete from formfav_meetings");
  formFav.clearFormFavReadCache();
  formFav.clearFormFavBackoff();
}

async function insertCatalog(date, savedAt, name) {
  await db.query(
    `insert into formfav_meetings (code, race_date, slug, timezone, country, track, abandoned, last_seen_at)
     values ('gallops', $1::date, 'gulfstream-park', 'America/New_York', 'us', 'Gulfstream Park', false, $2::timestamptz)`,
    [date, savedAt],
  );
  await db.query(
    `insert into formfav_cards (code, race_date, slug, race_number, country, track, race_name, race_class, distance, field_size, last_seen_at)
     values ('gallops', $1::date, 'gulfstream-park', 1, 'us', 'Gulfstream Park', $2, 'MDN', '6f', 1, $3::timestamptz)`,
    [date, name, savedAt],
  );
}

test("a stored meetings copy older than 7.5 minutes stays saved and not stale while FormFav is healthy", async () => {
  await clearMeetings();
  const savedAt = new Date(Date.now() - 10 * 60_000).toISOString();
  await insertCatalog(TODAY, savedAt, "Stored Maiden");
  formFav.setFormFavFetch(() => new Promise(() => undefined));
  const started = Date.now();
  const meetings = await json("/meetings?from=" + TODAY + "&race_codes=gallops&timezones=America/New_York&countries=us");
  assert.ok(Date.now() - started < 2_000, "stored meetings returned without waiting on FormFav");
  assert.equal(meetings.saved, true);
  assert.equal(meetings.stale, false);
  assert.equal(meetings.partial, false);
  assert.equal(meetings.meetings[0].races[0].name, "Stored Maiden");
});

test("a 429 pause still marks a stored meetings copy stale", async () => {
  await clearMeetings();
  const savedAt = new Date(Date.now() - 10 * 60_000).toISOString();
  await insertCatalog(TODAY, savedAt, "Paused Maiden");
  formFav.setFormFavFetch(async () => new Response(JSON.stringify({ detail: "Rate limit exceeded (daily quota)." }), {
    status: 429,
    headers: { "Content-Type": "application/json", "Retry-After": "90" },
  }));
  await json("/meetings?from=" + iso(-2) + "&race_codes=gallops&timezones=America/New_York&countries=us", 503);
  const meetings = await json("/meetings?from=" + TODAY + "&race_codes=gallops&timezones=America/New_York&countries=us");
  assert.equal(meetings.saved, true);
  assert.equal(meetings.stale, true);
  assert.equal(meetings.meetings[0].races[0].name, "Paused Maiden");
});

test("a dark day does not mark the range partial when stored meetings return before a slow live lookup", async () => {
  await clearMeetings();
  const savedAt = new Date().toISOString();
  await insertCatalog(TOMORROW, savedAt, "Tomorrow Maiden");
  formFav.setFormFavFetch(async (url) => {
    const date = new URL(url).searchParams.get("date");
    await new Promise((resolve) => setTimeout(resolve, 400));
    if (date === TODAY) return reply(200, { date, raceType: "gallops", meetings: [] });
    return reply(200, {
      date,
      raceType: "gallops",
      meetings: [{
        track: "Gulfstream Park",
        slug: "gulfstream-park",
        country: "us",
        abandoned: false,
        races: [{ raceNumber: 1, raceName: "Tomorrow Maiden", distance: "1200m", raceClass: "MDN", abandoned: false, startTime: date + "T17:00:00Z", timezone: "America/New_York", numberOfRunners: 1 }],
      }],
    });
  });
  const started = Date.now();
  const meetings = await json("/meetings?from=" + TODAY + "&to=" + TOMORROW + "&race_codes=gallops&timezones=America/New_York&countries=us");
  assert.ok(Date.now() - started < 2_000, "stored range returned before the live lookup finished");
  assert.equal(meetings.partial, false);
  assert.equal(meetings.meetings.some((meeting) => meeting.date === TOMORROW && meeting.slug === "gulfstream-park"), true);
});

test("a real FormFav failure still marks the range partial", async () => {
  await clearMeetings();
  const savedAt = new Date().toISOString();
  await insertCatalog(TOMORROW, savedAt, "Tomorrow Maiden");
  formFav.setFormFavFetch(async (url) => {
    const date = new URL(url).searchParams.get("date");
    if (date === TODAY) return reply(500, { detail: "boom" });
    return reply(200, { date, raceType: "gallops", meetings: [] });
  });
  const meetings = await json("/meetings?from=" + TODAY + "&to=" + TOMORROW + "&race_codes=gallops&timezones=America/New_York&countries=us");
  assert.equal(meetings.partial, true);
  assert.equal(meetings.meetings.some((meeting) => meeting.date === TOMORROW), true);
});
