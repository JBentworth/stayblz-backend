// SB-077: horse finish alerts were delayed by a stale FormFav /results/meeting cache and by
// formFavSync ignoring results_archive_races. These tests cover storedDecision refresh, archive
// alerts, the 5-day window, race-day polling jobs, and cache lookup errors.
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FORMFAV_API_KEY = "fk_test_only_sb077_key";
process.env.FORMFAV_INDEX = "off";

const formFav = require("../dist/lib/formFav");
const index = require("../dist/lib/formFavIndex");
const sync = require("../dist/lib/formFavSync");
const { supabase } = require("../dist/lib/supabase");

const NOW = Date.parse("2026-12-21T20:00:00.000Z"); // 3:00 PM America/New_York
const TODAY = "2026-12-21";
const YESTERDAY = "2026-12-20";
const FOUR_DAYS_AGO = "2026-12-17";
const SIX_DAYS_AGO = "2026-12-15";
const meetingUrl = (date) =>
  `https://api.formfav.com/v1/results/meeting?date=${date}&track=parx&country=us&race_code=gallops&timezone=America/New_York`;
const raceUrl = (date) =>
  `https://api.formfav.com/v1/results?date=${date}&track=parx&race=4&race_code=gallops&country=us&timezone=America/New_York`;

const pendingCard = (date, status = "pending") => ({
  date,
  track: "parx",
  races: [{ raceNumber: 4, resultStatus: status, startTime: `${date}T18:00:00Z`, abandoned: false, placings: [] }],
});
const finalCard = (date) => ({
  date,
  track: "parx",
  races: [{ raceNumber: 4, resultStatus: "final", startTime: `${date}T18:00:00Z`, abandoned: false, placings: [{ name: "Lucky Star", position: 2 }] }],
});

test("storedDecision refreshes an open /results/meeting on race day and the day after", () => {
  const staleAt = "2026-12-21T19:50:00.000Z";
  const freshAt = "2026-12-21T19:58:00.000Z";
  const pending = formFav.storedDecision(meetingUrl(TODAY), { savedAt: staleAt, body: pendingCard(TODAY) }, NOW);
  assert.equal(pending.use, false, "pending race-day card older than a few minutes is re-fetched");
  const interim = formFav.storedDecision(meetingUrl(TODAY), { savedAt: staleAt, body: pendingCard(TODAY, "interim") }, NOW);
  assert.equal(interim.use, false, "interim race-day card is re-fetched");
  const fresh = formFav.storedDecision(meetingUrl(TODAY), { savedAt: freshAt, body: pendingCard(TODAY) }, NOW);
  assert.equal(fresh.use, true, "a copy inside the short window is still served");
  const yesterday = formFav.storedDecision(meetingUrl(YESTERDAY), { savedAt: "2026-12-20T19:50:00.000Z", body: pendingCard(YESTERDAY) }, NOW);
  assert.equal(yesterday.use, false, "the day after still refreshes until every race is final");
  assert.equal(formFav.refreshWindowMs(meetingUrl(TODAY), pendingCard(TODAY), NOW), 3 * 60_000);
  assert.equal(formFav.refreshWindowMs(raceUrl(TODAY), { resultStatus: "pending", startTime: `${TODAY}T18:00:00Z` }, NOW), 3 * 60_000);
});

test("storedDecision keeps a fully finalized card and does not close a 0-race race day", () => {
  const oldFinal = formFav.storedDecision(meetingUrl(TODAY), { savedAt: "2026-12-21T12:00:00.000Z", body: finalCard(TODAY) }, NOW);
  assert.equal(oldFinal.use, true, "a fully finalized card stays cached");
  assert.equal(formFav.refreshWindowMs(meetingUrl(TODAY), finalCard(TODAY), NOW), 0);
  const empty = formFav.storedDecision(meetingUrl(TODAY), { savedAt: "2026-12-21T12:00:00.000Z", body: { date: TODAY, races: [] } }, NOW);
  assert.equal(empty.use, false, "0 races on race day is not treated as a closed card");
  const emptyYesterday = formFav.storedDecision(
    meetingUrl(YESTERDAY),
    { savedAt: "2026-12-20T12:00:00.000Z", body: { date: YESTERDAY, races: [] } },
    NOW,
  );
  assert.equal(emptyYesterday.use, false, "0 races the day after still refreshes");
  const emptyTwoDaysAgo = formFav.storedDecision(
    meetingUrl("2026-12-19"),
    { savedAt: "2026-12-19T12:00:00.000Z", body: { date: "2026-12-19", races: [] } },
    NOW,
  );
  assert.equal(emptyTwoDaysAgo.use, false, "0 races two days ago still refreshes inside the settle window");
  const emptyThreeDaysAgo = formFav.storedDecision(
    meetingUrl("2026-12-18"),
    { savedAt: "2026-12-18T12:00:00.000Z", body: { date: "2026-12-18", races: [] } },
    NOW,
  );
  assert.equal(emptyThreeDaysAgo.use, false, "0 races three days ago still refreshes inside the settle window");
  const emptySettled = formFav.storedDecision(
    meetingUrl("2026-12-17"),
    { savedAt: "2026-12-17T12:00:00.000Z", body: { date: "2026-12-17", races: [] } },
    NOW,
  );
  assert.equal(emptySettled.use, true, "0 races older than the settle window can stay stored");
  const pastFinal = formFav.storedDecision(meetingUrl("2026-12-10"), { savedAt: "2026-12-10T22:00:00.000Z", body: finalCard("2026-12-10") }, NOW);
  assert.equal(pastFinal.use, true);
});

test("race-day polling stays bounded to yesterday, today, tomorrow, and recent unfinished cards", () => {
  index.resetIndex(() => new Date(NOW));
  const jobs = index.raceDayPollJobs();
  const dates = [...new Set(jobs.map((job) => job.date))].sort();
  assert.deepEqual(dates, [YESTERDAY, TODAY, "2026-12-22"]);
  assert.equal(jobs.length, 6, "gallops and harness for each open day");
  assert.equal(index.RACE_DAY_POLL_MS, 3 * 60_000);
});

test("a failed cache lookup is retried once and does not fall through to a live FormFav call", async () => {
  let lookups = 0;
  let live = 0;
  formFav.setFormFavFetch(async () => {
    live += 1;
    return new Response(JSON.stringify({ races: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
  });
  formFav.setFormFavSavedLookup(async () => {
    lookups += 1;
    throw new Error("archive read failed fk_should_not_be_logged");
  });
  await assert.rejects(() => formFav.fetchJson("/results/meeting", { date: TODAY, track: "parx", country: "us", race_code: "gallops", timezone: "America/New_York" }), (error) => {
    assert.equal(error.status, 503);
    return true;
  });
  assert.equal(lookups, 2, "the lookup is retried once");
  assert.equal(live, 0, "a failed lookup is not treated as nothing stored");

  lookups = 0;
  live = 0;
  formFav.setFormFavSavedLookup(async () => {
    lookups += 1;
    if (lookups === 1) throw new Error("temporary archive timeout");
    return null;
  });
  const body = await formFav.fetchJson("/results/meeting", { date: TODAY, track: "parx", country: "us", race_code: "gallops", timezone: "America/New_York" });
  assert.equal(lookups, 2);
  assert.equal(live, 1);
  assert.deepEqual(body.races, []);
  formFav.setFormFavSavedLookup(null);
  formFav.setFormFavFetch(null);
});

const USER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
let database, db;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id,email) values($1,$2)", [USER, "rider@example.test"]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [USER, "rider@example.test", "Riley", "Rider"]);
});

after(async () => {
  formFav.setFormFavFetch(null);
  formFav.setFormFavSavedLookup(null);
  index.setIndexStore(undefined);
  index.resetIndex();
  await database.close();
});

beforeEach(async () => {
  await db.query("delete from chat_alerts where user_id=$1", [USER]);
  await db.query("delete from virtual_horses where user_id=$1", [USER]);
  await db.query("delete from results_archive_races");
  index.setIndexStore(null);
  index.resetIndex(() => new Date());
});

async function linkHorse(name, code = "gallops") {
  const linkedAt = new Date(Date.now() - 10 * 86400000).toISOString();
  await db.query(
    "insert into virtual_horses(user_id, added_by, source, name, formfav_name, formfav_code, formfav_key, formfav_linked_at) values($1,$1,'formfav',$2,$2,$3,$4,$5)",
    [USER, name, code, `${code}|${name.trim().toLowerCase()}`, linkedAt],
  );
}

async function insertArchiveRace({ date, name, finish, raceNumber = 4, track = "parx", trackName = "Parx", code = "gallops" }) {
  await db.query(
    `insert into results_archive_races
      (race_date, track_slug, track_name, country, code, race_number, starters, finishing_order, source, search_text, finalized)
     values ($1::date, $2, $3, 'us', $4, $5, 6, $6::jsonb, 'test', $7, true)`,
    [date, track, trackName, code, raceNumber, JSON.stringify([{ finish, name }]), name],
  );
}

async function resultAlerts() {
  const { rows } = await db.query(
    "select chat_title as title, body, kind from chat_alerts where user_id=$1 and kind='race_result' order by created_at, chat_title",
    [USER],
  );
  return rows;
}

test("results_archive_races fires a deduped horse finish alert", async () => {
  await linkHorse("Lucky Star");
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  await insertArchiveRace({ date: today, name: "Lucky Star", finish: 2 });
  const first = await sync.syncFormFav();
  assert.equal(first.failed, 0, JSON.stringify(first));
  const alerts = await resultAlerts();
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].title, "Lucky Star finished 2nd");
  assert.match(alerts[0].body, /Race 4 · Parx/);
  const again = await sync.syncFormFav();
  assert.equal(again.saved, 0, "the same archive finish is not notified twice");
  assert.equal((await resultAlerts()).length, 1);
});

test("the result alert window keeps a finish from 4 days ago and drops one from 6 days ago", async () => {
  await linkHorse("Lucky Star");
  const nyDate = (offset) => {
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
    return new Date(Date.parse(`${today}T12:00:00Z`) + offset * 86400000).toISOString().slice(0, 10);
  };
  await insertArchiveRace({ date: nyDate(-4), name: "Lucky Star", finish: 3, raceNumber: 5 });
  await insertArchiveRace({ date: nyDate(-6), name: "Lucky Star", finish: 1, raceNumber: 6 });
  const run = await sync.syncFormFav();
  assert.equal(run.failed, 0, JSON.stringify(run));
  const alerts = await resultAlerts();
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].title, "Lucky Star finished 3rd");
});

test("an index finish and the same archive finish share one alert", async () => {
  await linkHorse("Lucky Star");
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  const world = {
    [`gallops|${today}|parx`]: {
      track: "Parx",
      country: "us",
      races: [
        {
          raceNumber: 4,
          raceName: "Allowance",
          distance: "1308m",
          startTime: `${today}T18:00:00Z`,
          resultStatus: "final",
          abandoned: false,
          placings: [
            { name: "Lucky Star", jockey: "J. Acosta", trainer: "Bob Smith", number: 1, position: 2, scratched: false },
            { name: "Other One", jockey: "A. Rider", trainer: "T. Two", number: 2, position: 1, scratched: false },
          ],
        },
      ],
    },
  };
  formFav.setFormFavFetch(async (url) => {
    const u = new URL(url);
    const p = Object.fromEntries(u.searchParams);
    const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    if (u.pathname === "/v1/form/meetings") {
      const meetings = Object.entries(world)
        .filter(([k]) => k.startsWith(`${p.race_code}|${p.date}|`))
        .map(([k, m]) => ({ track: m.track, slug: k.split("|")[2], country: m.country, abandoned: false }));
      return reply(200, { date: p.date, raceType: p.race_code, meetings });
    }
    if (u.pathname === "/v1/results/meeting") {
      const m = world[`${p.race_code}|${p.date}|${p.track}`];
      return m ? reply(200, { date: p.date, track: p.track, races: m.races }) : reply(404, { detail: "Not Found" });
    }
    return reply(404, { detail: "Not Found" });
  });
  await index.refreshIndex();
  await insertArchiveRace({ date: today, name: "Lucky Star", finish: 2 });
  const run = await sync.syncFormFav();
  assert.equal(run.failed, 0, JSON.stringify(run));
  const alerts = await resultAlerts();
  assert.equal(alerts.length, 1, "index and archive share the same result ref");
  assert.equal(alerts[0].title, "Lucky Star finished 2nd");
  formFav.setFormFavFetch(null);
});
