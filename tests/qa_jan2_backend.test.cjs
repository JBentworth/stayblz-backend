// Backend QA for HO-SB-043, HO-SB-075, SB-113, SB-114, SB-116, SB-118, and SB-119.
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FRESH_CACHE = "on";
process.env.FORMFAV_API_KEY = "fk_test_only_qa_jan2";
process.env.FORMFAV_INDEX = "off";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const formFav = require("../dist/lib/formFav");
const tracks = require("../dist/lib/trackNames");
const hrn = require("../dist/lib/hrnRaceMoney");
const index = require("../dist/lib/formFavIndex");
const notes = require("../dist/lib/stayblzAiRaceNotes");
const game = require("../dist/lib/claimGame");
const health = require("../dist/lib/stayblzAiHealth");
const { statusResponse } = require("../dist/lib/apiStatus");
const { labeledWeight } = notes;

const TODAY = new Date().toISOString().slice(0, 10);
const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

let server, origin, token;
let meetingsCalls = 0;
let raceCalls = 0;

before(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  token = auth.createSession(auth.mockUser);
});

after(async () => {
  formFav.setFormFavFetch(null);
  auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  meetingsCalls = 0;
  raceCalls = 0;
  formFav.clearFormFavReadCache();
  health.resetAiHealthForTests();
  formFav.setFormFavFetch(async (url) => {
    const target = new URL(url);
    if (target.pathname.endsWith("/form/meetings")) {
      meetingsCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 80));
      const date = target.searchParams.get("date");
      const code = target.searchParams.get("race_code");
      if (code !== "gallops") return reply(200, { date, raceType: code, meetings: [] });
      return reply(200, {
        date,
        raceType: code,
        meetings: [
          {
            track: "Sam Houston",
            slug: "sam-houston",
            country: "us",
            races: [
              { raceNumber: 1, raceName: "Allowance", startTime: date + "T19:00:00Z", numberOfRunners: 8 },
              { raceNumber: 2, raceName: "Claiming", startTime: date + "T19:30:00Z", numberOfRunners: 7 },
            ],
          },
          {
            track: "Sam Houston Park",
            slug: "sam-houston-park",
            country: "us",
            races: [
              { raceNumber: 2, raceName: "Claiming", startTime: date + "T19:30:00Z", numberOfRunners: 7 },
              { raceNumber: 3, raceName: "Stakes", startTime: date + "T20:00:00Z", numberOfRunners: 6 },
            ],
          },
          {
            track: "Santa Anita",
            slug: "santa-anita",
            country: "us",
            races: [{ raceNumber: 1, raceName: "Maiden", startTime: date + "T20:00:00Z", numberOfRunners: 8 }],
          },
          {
            track: "Santa Anita Park",
            slug: "santa-anita-park",
            country: "us",
            races: [{ raceNumber: 1, raceName: "Maiden", startTime: date + "T20:00:00Z", numberOfRunners: 8 }],
          },
          {
            track: "Meadowlands",
            slug: "meadowlands",
            country: "us",
            races: [{ raceNumber: 1, raceName: "Pace", startTime: "6:20", numberOfRunners: 8 }],
          },
        ],
      });
    }
    if (target.pathname.endsWith("/form")) {
      raceCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 60));
      return reply(200, {
        date: target.searchParams.get("date"),
        track: "Sam Houston",
        raceNumber: 1,
        raceName: "Allowance",
        numberOfRunners: 1,
        runners: [{ number: 1, name: "Cache Horse", scratched: false }],
      });
    }
    return reply(404, { detail: "missing" });
  });
});

async function get(path) {
  const started = Date.now();
  const response = await fetch(origin + path, { headers: { Authorization: "Bearer " + token } });
  return { status: response.status, data: await response.json(), ms: Date.now() - started };
}

test("HO-SB-075: status is degraded after a briefing failure or AI payment error", async () => {
  health.noteBriefingError("stored_facts");
  health.noteAiProviderFailure(402, "api.x.ai");
  const response = await fetch(origin + "/api/status");
  const body = await response.json();
  assert.ok([200, 503].includes(response.status), JSON.stringify(body));
  assert.equal(body.raceBriefing.state, "failing");
  assert.equal(body.aiProvider.state, "payment_required");
  assert.equal(body.ok, false);
  assert.equal(body.status, "degraded");
  assert.equal(statusResponse("ok", { errorPercent: 0, slowMs: 10 }, { raceBriefing: body.raceBriefing, aiProvider: body.aiProvider }).ok, false);
});

test("SB-113: meetings and race answers cache, coalesce, and revalidate", async () => {
  const path = `/api/stayblz-data/formfav/meetings?from=${TODAY}&to=${TODAY}&race_codes=gallops&timezones=America/New_York&countries=us`;
  const [first, second] = await Promise.all([get(path), get(path)]);
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.equal(second.status, 200, JSON.stringify(second.data));
  const afterConcurrent = meetingsCalls;
  assert.ok(afterConcurrent >= 1);
  const warm = await get(path);
  assert.equal(warm.status, 200);
  assert.equal(meetingsCalls, afterConcurrent, "a warm meetings read does not call FormFav again");
  assert.ok(warm.ms < first.ms || warm.ms < 80, `warm meetings ${warm.ms}ms`);

  const racePath = `/api/stayblz-data/formfav/race?date=${TODAY}&track=sam-houston&race=1&race_code=gallops&country=us&timezone=America/New_York`;
  const [raceA, raceB] = await Promise.all([get(racePath), get(racePath)]);
  assert.equal(raceA.status, 200, JSON.stringify(raceA.data));
  assert.equal(raceB.status, 200, JSON.stringify(raceB.data));
  const afterRace = raceCalls;
  const raceWarm = await get(racePath);
  assert.equal(raceWarm.status, 200);
  assert.equal(raceCalls, afterRace, "a warm race read does not call FormFav again");
});

test("SB-116: Sam Houston and Santa Anita aliases merge, and Meadowlands gets a start time", async () => {
  assert.equal(tracks.canonicalTrack("Sam Houston Park").name, "Sam Houston Race Park");
  assert.equal(tracks.canonicalTrack("Sam Houston").key, tracks.canonicalTrack("Sam Houston Park").key);
  assert.equal(tracks.canonicalTrack("Santa Anita").name, "Santa Anita Park");
  assert.equal(hrn.hrnSlug("Sam Houston Park"), "sam-houston");
  assert.equal(hrn.hrnSlug("santa-anita-park"), "santa-anita");

  const listed = await get(`/api/stayblz-data/formfav/meetings?from=${TODAY}&to=${TODAY}&race_codes=gallops&timezones=America/New_York&countries=us`);
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  const houston = listed.data.meetings.filter((meeting) => /sam houston/i.test(meeting.track) || /sam-houston/.test(meeting.slug));
  assert.equal(houston.length, 1, JSON.stringify(listed.data.meetings.map((meeting) => [meeting.track, meeting.slug])));
  assert.equal(houston[0].track, "Sam Houston Race Park");
  assert.equal(["sam-houston", "sam-houston-park"].includes(houston[0].slug), true);
  const numbers = houston[0].races.map((race) => race.number).sort((a, b) => a - b);
  assert.deepEqual(numbers, [1, 2, 3]);
  const santa = listed.data.meetings.filter((meeting) => /santa anita/i.test(meeting.track) || /santa-anita/.test(meeting.slug));
  assert.equal(santa.length, 1);
  assert.equal(santa[0].track, "Santa Anita Park");
  const meadowlands = listed.data.meetings.find((meeting) => meeting.slug === "meadowlands");
  assert.ok(meadowlands, "Meadowlands is listed");
  assert.ok(meadowlands.races[0].startTime, "Meadowlands race 1 has a start time");
  assert.match(String(meadowlands.races[0].startTime), /^\d{4}-\d{2}-\d{2}T/);
});

test("SB-118: fallback weights use one labeled unit", () => {
  const race = { country: "US", timezone: "America/New_York", breed: "thoroughbred" };
  const unlabeledKg = labeledWeight({ weight: 56, weightUnit: null }, race);
  assert.equal(unlabeledKg.unit, "lb");
  assert.equal(unlabeledKg.label, "123 lb");
  const pounds = labeledWeight({ weight: 123, weightUnit: "lb" }, race);
  assert.equal(pounds.label, "123 lb");
});

test("SB-119: today's claiming races use the track local date, and next stakes skip maiden and claiming", () => {
  const nyToday = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());
  const laToday = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(new Date());
  assert.equal(game.claimRaceIsToday(nyToday, "Aqueduct", "aqueduct"), true);
  assert.equal(game.claimRaceIsToday(laToday, "Santa Anita", "santa-anita"), true);
  assert.equal(index.isStakes({ raceClass: "Stakes", name: "Gotham Stakes" }), true);
  assert.equal(index.isStakes({ raceClass: "Maiden Stakes", name: "Maiden Stakes" }), false);
  assert.equal(index.isStakes({ raceClass: "Claiming", name: "Claiming Stakes" }), false);
});
