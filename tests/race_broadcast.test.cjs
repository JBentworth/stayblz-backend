const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
delete process.env.FEATURE_RACE_BROADCAST_LINKS;
delete process.env.LA_ENTRIES_INGEST;
delete process.env.FORMFAV_PUBLIC_MEETINGS;
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { parseLarcCard, cardFromFormFav } = require("../dist/lib/laCard");
const { titleRace, postOffsetStart, planSegments } = require("../dist/lib/raceMatch");
const { saveEntryCard, setLaEntriesIo, calendarDates, robotsAllows } = require("../dist/lib/laEntries");

const sheet = fs.readFileSync("tests/fixtures/larc-20261212.txt", "utf8");
const ann = "a1111111-1111-4111-8111-111111111111";
let database, server, origin, token;

before(async () => {
  database = await installDatabase(supabase);
  await database.db.query("insert into auth.users(id, email) values ($1, $2)", [ann, "ann@example.test"]);
  await database.db.query("update accounts set email=$2, first_name='Ann', last_name='Archer' where id=$1", [ann, "ann@example.test"]);
  token = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "admin", email: "ann@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});
after(async () => {
  auth.destroySession(token);
  setLaEntriesIo(null);
  if (server) await new Promise((resolve) => server.close(resolve));
  if (database) await database.close();
});

async function call(path, method = "GET", body) {
  const response = await fetch(origin + path, {
    method,
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

test("the Dec 12 sheet parses without odds, and titles and post offsets match", () => {
  assert.equal(sheet.includes("5-1"), false);
  assert.equal(sheet.includes("Last 4"), false);
  const card = parseLarcCard(sheet);
  assert.equal(card.date, "2026-12-12");
  assert.equal(card.source, "larc_pdf");
  assert.equal(card.races.length, 8);
  assert.equal(card.races[0].breed, "thoroughbred");
  assert.equal(card.races[0].postTime, "17:45");
  assert.equal(card.races[0].runners[0].horse, "Could Be Gold");
  assert.equal(card.races[0].runners[0].jockey, "A Escobedo");
  assert.equal(card.races[2].breed, "quarter_horse");
  assert.equal(card.races[2].distanceValue, 350);
  assert.equal(card.races[2].runners.some((row) => row.horse === "Solve It"), true);
  const tempting = card.races[2].runners.find((row) => row.horse === "Aint It Tempting");
  assert.equal(tempting?.trainer, "James J. Gonzales II");
  const lethal = card.races[7].runners.find((row) => row.program === "7");
  assert.equal(lethal?.horse, "Lethal Cowboy 123");
  assert.equal(lethal?.trainer, "Marc E. Barton and Jimmy Jungers");
  assert.deepEqual(titleRace("Gulfstream Park December 12, 2026 Race 11"), { track: "Gulfstream Park", date: "2026-12-12", raceNumber: 11 });
  assert.deepEqual(titleRace("Mohawk, Sbred, December 12, 2026 Race 8"), { track: "Mohawk, Sbred", date: "2026-12-12", raceNumber: 8 });
  const offset = postOffsetStart({
    date: "2026-12-12",
    postTime: "17:45",
    zone: "America/Los_Angeles",
    streamStartedAt: "2026-12-13T01:10:00.000Z",
    durationSec: 4 * 3600,
  });
  assert.equal(offset.startSec, 32 * 60);
  assert.equal(offset.label, "Approx");
  const clamped = postOffsetStart({
    date: "2026-12-12",
    postTime: "17:45",
    zone: "America/Los_Angeles",
    streamStartedAt: "2026-12-13T01:10:00.000Z",
    durationSec: 100,
  });
  assert.equal(clamped.startSec, 99);
  assert.equal(robotsAllows(null, "/Admin/pdfs/Wagering/20261212.pdf"), true);
  assert.equal(robotsAllows("User-agent: *\nDisallow: /Admin\n", "/Admin/pdfs/Wagering/20261212.pdf"), false);
  assert.deepEqual(calendarDates('<a href="https://www.drf.com/x">DRF</a><a href="/Admin/pdfs/Wagering/20261212.pdf">card</a>'), ["2026-12-12"]);
});

test("a Stayblz horse is only suggested, and the broadcast routes return the card", async () => {
  await database.db.query("insert into owner_horses (id, owner_id, name, breed) values ($1, $2, 'Could Be Gold', 'Thoroughbred')", ["11111111-1111-4111-8111-111111111111", ann]);
  const saved = await saveEntryCard(parseLarcCard(sheet));
  assert.equal(saved.skipped, false);
  assert.equal(saved.races, 8);
  const confirmed = await database.db.query("select count(*)::int as n from racing_runners where suggestion_status = 'confirmed'");
  assert.equal(confirmed.rows[0].n, 0);
  const hinted = await database.db.query("select suggestion_status, morning_line from racing_runners r join racing_horses h on h.id = r.horse_id where h.name = 'Could Be Gold'");
  assert.equal(hinted.rows[0].suggestion_status, "suggested");
  assert.equal(hinted.rows[0].morning_line, "");
  const again = await saveEntryCard(parseLarcCard(sheet));
  assert.equal(again.races, 8);
  const videos = [{
    id: "LIVEvideo01",
    title: "Live Stream of Nighttime Meet - Saturday, December 12",
    track: "Los Alamitos Race Course",
    kind: "card",
    startedAt: "2026-12-13T01:10:00.000Z",
    durationSec: 4 * 3600,
  }, {
    id: "GULFrace011",
    title: "Gulfstream Park December 12, 2026 Race 11",
    track: "Gulfstream Park",
    kind: "race",
    startedAt: null,
    durationSec: 120,
  }];
  const { planSegments } = require("../dist/lib/raceMatch");
  const races = (await database.db.query("select r.id, r.race_number as number, r.post_time, d.race_date::text as date, t.name as track, t.time_zone as zone from racing_races r join racing_days d on d.id = r.day_id join racing_tracks t on t.id = d.track_id")).rows;
  const plans = planSegments(races.map((row) => ({ ...row, postTime: row.post_time, zone: row.zone })), videos);
  assert.ok(plans.some((row) => row.method === "post_offset" && row.confidence === "medium"));
  assert.equal(plans.some((row) => row.method === "title" && row.videoId === "GULFrace011"), false);
  const gold = (await database.db.query("select r.id from racing_races r join racing_runners n on n.race_id = r.id join racing_horses h on h.id = n.horse_id where h.name = 'Could Be Gold'")).rows[0];
  const first = plans.find((row) => row.raceId === gold.id && row.method === "post_offset");
  assert.ok(first, JSON.stringify(plans.slice(0, 2)));
  await database.db.query(
    "insert into race_video_segments (race_id, youtube_video_id, start_sec, method, confidence, status) values ($1, $2, $3, $4, $5, 'auto')",
    [first.raceId, first.videoId, first.startSec, first.method, first.confidence],
  );
  const list = await call("/api/tv/races?video=LIVEvideo01");
  assert.equal(list.status, 200, JSON.stringify(list.data));
  assert.equal(list.data.races[0].label, "Approx");
  assert.equal(list.data.races[0].runners.some((row) => row.odds), false);
  const horse = await call("/api/horses/11111111-1111-4111-8111-111111111111/races");
  assert.equal(horse.status, 200, JSON.stringify(horse.data));
  assert.equal(horse.data.races[0].suggested, true);
  assert.equal(horse.data.races[0].watch.videoId, "LIVEvideo01");
  const replays = await call("/api/tv/replays");
  assert.equal(replays.status, 200);
  assert.equal(Array.isArray(replays.data.replays), true);
  assert.equal(Object.hasOwn(replays.data.replays[0].runners[0], "odds"), false);
  const mark = await call("/api/admin/race-segments/" + first.raceId + "/mark", "POST", { videoId: "LIVEvideo01", startSec: 90 });
  assert.equal(mark.status, 200, JSON.stringify(mark.data));
  assert.equal(mark.data.segment.method, "staff_mark");
  assert.equal(mark.data.segment.status, "confirmed");
  const formfav = cardFromFormFav({
    track: "Gulfstream Park",
    date: "2026-12-12",
    code: "gallops",
    races: [{ number: 11, name: "Allowance", distance: "6f", startTime: "2026-12-12T17:10:00-05:00", runners: [{ name: "Could Be Gold", jockey: "A Rider", trainer: "A Trainer", number: 1 }] }],
  });
  assert.equal(formfav.source, "formfav");
  assert.equal(formfav.races[0].breed, "thoroughbred");
  await saveEntryCard(formfav);
  const still = await database.db.query("select suggestion_status from racing_runners r join racing_horses h on h.id = r.horse_id where h.name = 'Could Be Gold'");
  assert.ok(still.rows.every((row) => row.suggestion_status !== "confirmed"));
});

test("the flag hides the routes", async () => {
  process.env.FEATURE_RACE_BROADCAST_LINKS = "off";
  try {
    assert.equal((await call("/api/tv/replays")).status, 404);
    assert.equal((await call("/api/tv/races?video=LIVEvideo01")).status, 404);
  } finally {
    delete process.env.FEATURE_RACE_BROADCAST_LINKS;
  }
});
