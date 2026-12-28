// Upcoming vs past stakes buckets, late-pay windows, and verified past results.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FEATURE_NOMINATIONS_CALENDAR = "on";
delete process.env.FEATURE_STAKES_UPCOMING_PAST;

const { installDatabase } = require("./support/pgrest.cjs");
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { utahToday } = require("../dist/lib/appTime");
const { stakesUpcomingPastOn, featureFlags } = require("../dist/lib/features");
const { stakeStatus, stakeNamesMatch, parseStakeStatusFilter } = require("../dist/lib/nominationStakeStatus");

function daysFromToday(days) {
  const [year, month, day] = utahToday().split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

const owner = "a1111111-1111-4111-8111-111111111111";
const track = "33333333-3333-4333-8333-333333333333";
const upcomingRace = "44444444-4444-4444-8444-444444444441";
const lateRace = "44444444-4444-4444-8444-444444444442";
const pastRace = "44444444-4444-4444-8444-444444444443";
const unmatchedPast = "44444444-4444-4444-8444-444444444444";
const upcomingDeadline = "88888888-8888-4888-8888-888888888881";
const lateOriginal = "88888888-8888-4888-8888-888888888882";
const lateSupplement = "88888888-8888-4888-8888-888888888883";
const pastDeadline = "88888888-8888-4888-8888-888888888884";
const unmatchedDeadline = "88888888-8888-4888-8888-888888888885";

let database;
let db;
let server;
let origin;
let token;

async function call(path) {
  const response = await fetch(origin + path, {
    headers: { Authorization: "Bearer " + token },
  });
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id, email) values ($1, $2)", [owner, "owner@example.test"]);
  await db.query("select public.ensure_account($1)", [owner]);
  await db.query(
    "insert into nomination_tracks (id, name, short_name, city, state, timezone) values ($1, 'Los Alamitos', 'LA', 'Cypress', 'CA', 'America/Los_Angeles')",
    [track],
  );
  const futureNom = daysFromToday(12);
  const passedNom = daysFromToday(-20);
  const lateDue = daysFromToday(8);
  const ranOn = daysFromToday(-40);
  const unmatchedOn = daysFromToday(-35);
  await db.query(
    `insert into nomination_races (id, name, year, track_id, status, eligibility_breed, source_kind, race_date_start, race_date_end)
     values
      ($1, 'Upcoming Derby', 2027, $5, 'published', 'quarter_horse', 'official', $6, $6),
      ($2, 'Late Pay Futurity', 2027, $5, 'published', 'quarter_horse', 'official', $7, $7),
      ($3, 'Champion of Champions', 2026, $5, 'published', 'quarter_horse', 'official', $8, $8),
      ($4, 'Unmatched Overnight Stake', 2026, $5, 'published', 'quarter_horse', 'official', $9, $9)`,
    [upcomingRace, lateRace, pastRace, unmatchedPast, track, daysFromToday(40), daysFromToday(25), ranOn, unmatchedOn],
  );
  await db.query(
    `insert into nomination_deadlines (id, race_id, seq, kind, label, due_on, amount_cents, status, verification, source_kind)
     values
      ($1, $2, 1, 'original_nomination', 'Original nomination', $3, 25000, 'published', 'verified', 'official'),
      ($4, $5, 1, 'original_nomination', 'Original nomination', $6, 50000, 'published', 'verified', 'official'),
      ($7, $5, 2, 'supplement', 'Supplemental nomination', $8, 75000, 'published', 'verified', 'official'),
      ($9, $10, 1, 'original_nomination', 'Original nomination', $11, 10000, 'published', 'verified', 'official'),
      ($12, $13, 1, 'original_nomination', 'Original nomination', $14, 10000, 'published', 'verified', 'official')`,
    [
      upcomingDeadline, upcomingRace, futureNom,
      lateOriginal, lateRace, passedNom,
      lateSupplement, lateDue,
      pastDeadline, pastRace, daysFromToday(-50),
      unmatchedDeadline, unmatchedPast, daysFromToday(-45),
    ],
  );
  const race = await db.query(
    `insert into formfav_races (race_date, code, slug, track, country, race_number, race_name, race_class)
     values ($1, 'gallops', 'los-alamitos', 'Los Alamitos', 'us', 8, 'Champion of Champions', 'Stakes')
     returning id`,
    [ranOn],
  );
  const horses = await db.query(
    `insert into formfav_horses (horse_key, code, horse_name, last_date) values
      ('gallops|first winner', 'gallops', 'First Winner', $1),
      ('gallops|second place', 'gallops', 'Second Place', $1),
      ('gallops|third place', 'gallops', 'Third Place', $1)
     returning id, horse_name`,
    [ranOn],
  );
  const byName = Object.fromEntries(horses.rows.map((row) => [row.horse_name, row.id]));
  await db.query(
    `insert into formfav_starts (race_id, horse_id, position) values ($1, $2, 1), ($1, $3, 2), ($1, $4, 3)`,
    [race.rows[0].id, byName["First Winner"], byName["Second Place"], byName["Third Place"]],
  );
  token = auth.createSession({ id: owner, username: "owner@example.test", displayName: "Owner", role: "member", email: "owner@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  delete process.env.FEATURE_STAKES_UPCOMING_PAST;
  auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

test("the upcoming/past flag stays off unless it is exactly on", () => {
  delete process.env.FEATURE_STAKES_UPCOMING_PAST;
  assert.equal(stakesUpcomingPastOn(), false);
  process.env.FEATURE_STAKES_UPCOMING_PAST = "ON";
  assert.equal(stakesUpcomingPastOn(), false);
  process.env.FEATURE_STAKES_UPCOMING_PAST = "true";
  assert.equal(stakesUpcomingPastOn(), false);
  process.env.FEATURE_STAKES_UPCOMING_PAST = "on";
  assert.equal(stakesUpcomingPastOn(), true);
  assert.equal(featureFlags().stakesUpcomingPast, true);
  delete process.env.FEATURE_STAKES_UPCOMING_PAST;
});

test("classification keeps a future nomination upcoming and a late window open", () => {
  const today = "2026-12-28";
  const upcoming = stakeStatus(
    { race_date_end: "2027-02-01" },
    [{ kind: "original_nomination", due_on: "2027-01-10" }],
    [],
    today,
  );
  assert.equal(upcoming.statusBucket, "upcoming");
  assert.equal(upcoming.latePayAvailable, false);
  assert.equal(upcoming.nextPaymentDeadline, "2027-01-10");

  const late = stakeStatus(
    { race_date_end: "2027-02-01" },
    [
      { kind: "original_nomination", due_on: "2026-12-01" },
      { kind: "supplement", due_on: "2027-01-15" },
    ],
    [],
    today,
  );
  assert.equal(late.statusBucket, "upcoming");
  assert.equal(late.latePayAvailable, true);
  assert.equal(late.latePayDeadline, "2027-01-15");

  const ran = stakeStatus(
    { race_date_end: "2026-07-04" },
    [{ kind: "original_nomination", due_on: "2026-06-01" }],
    [],
    today,
  );
  assert.equal(ran.statusBucket, "past");
  assert.equal(ran.latePayAvailable, false);
  assert.equal(ran.raceOn, "2026-07-04");
});

test("result names match only when the stakes title is specific", () => {
  assert.equal(stakeNamesMatch("Champion of Champions", "Champion of Champions"), true);
  assert.equal(stakeNamesMatch("Champion of Champions", "Champion of Champions G1"), true);
  assert.equal(stakeNamesMatch("Derby", "California Derby"), false);
  assert.equal(stakeNamesMatch("Champion of Champions", "Golden State Million"), false);
  assert.equal(parseStakeStatusFilter("past").status, "past");
  assert.equal(parseStakeStatusFilter("nope").error, "Status is upcoming, past, or all.");
});

test("flag off keeps the mixed race list and omits the new fields", async () => {
  delete process.env.FEATURE_STAKES_UPCOMING_PAST;
  const page = await call("/api/nominations/races?q=Champion%20of%20Champions&limit=20");
  assert.equal(page.status, 200, JSON.stringify(page.data));
  const card = (page.data.races ?? []).find((row) => row.id === pastRace);
  assert.ok(card, JSON.stringify(page.data));
  assert.equal(Object.hasOwn(card, "statusBucket"), false);
  assert.equal(Object.hasOwn(card, "latePayAvailable"), false);
  assert.equal(Object.hasOwn(card, "result"), false);
  assert.equal(Object.hasOwn(page.data, "upcomingCount"), false);
  const mixed = await call("/api/nominations/races?limit=50");
  assert.equal(mixed.status, 200, JSON.stringify(mixed.data));
  const ids = (mixed.data.races ?? []).map((row) => row.id);
  assert.equal(ids.includes(upcomingRace), true);
  assert.equal(ids.includes(pastRace), true);
});

test("flag on splits upcoming and past, keeps late pay upcoming, and attaches a verified result", async () => {
  process.env.FEATURE_STAKES_UPCOMING_PAST = "on";
  const upcoming = await call("/api/nominations/races?status=upcoming&limit=50");
  assert.equal(upcoming.status, 200, JSON.stringify(upcoming.data));
  assert.equal(upcoming.data.status, "upcoming");
  const upcomingIds = (upcoming.data.races ?? []).map((row) => row.id);
  assert.equal(upcomingIds.includes(upcomingRace), true);
  assert.equal(upcomingIds.includes(lateRace), true);
  assert.equal(upcomingIds.includes(pastRace), false);
  const futureCard = upcoming.data.races.find((row) => row.id === upcomingRace);
  assert.equal(futureCard.statusBucket, "upcoming");
  assert.equal(futureCard.latePayAvailable, false);
  assert.ok(futureCard.nextPaymentDeadline);
  const lateCard = upcoming.data.races.find((row) => row.id === lateRace);
  assert.equal(lateCard.statusBucket, "upcoming");
  assert.equal(lateCard.latePayAvailable, true);
  assert.ok(lateCard.latePayDeadline);

  const past = await call("/api/nominations/races?status=past&limit=50");
  assert.equal(past.status, 200, JSON.stringify(past.data));
  const pastIds = (past.data.races ?? []).map((row) => row.id);
  assert.equal(pastIds.includes(pastRace), true);
  assert.equal(pastIds.includes(unmatchedPast), true);
  assert.equal(pastIds.includes(upcomingRace), false);
  const matched = past.data.races.find((row) => row.id === pastRace);
  assert.equal(matched.statusBucket, "past");
  assert.equal(matched.result.winner, "First Winner");
  assert.equal(matched.result.runnerUp, "Second Place");
  assert.equal(matched.result.third, "Third Place");
  assert.equal(matched.result.source, "formfav");
  const unmatched = past.data.races.find((row) => row.id === unmatchedPast);
  assert.equal(unmatched.statusBucket, "past");
  assert.equal(unmatched.result, null);

  const detail = await call(`/api/nominations/races/${pastRace}`);
  assert.equal(detail.status, 200, JSON.stringify(detail.data));
  assert.equal(detail.data.race.statusBucket, "past");
  assert.equal(detail.data.race.result.winner, "First Winner");

  const bad = await call("/api/nominations/races?status=soon");
  assert.equal(bad.status, 400);

  delete process.env.FEATURE_STAKES_UPCOMING_PAST;
});
